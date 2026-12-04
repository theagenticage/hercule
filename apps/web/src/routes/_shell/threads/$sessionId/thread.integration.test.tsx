/**
 * Tests the thread screen against a stubbed controller.
 *
 * These tests cover the transcript's rendering, the live turn's divider, the
 * token tap and the header's breadcrumb. They drive the app only through
 * `renderApp` and the `LiveStub`, and never import the screen's own modules.
 *
 * The fixtures use the event shapes from
 * `packages/client-core/src/threads/turns.test.ts`:
 * - A `user_message` item has `detail: { text }` on both `item.started` and
 *   `item.completed`.
 * - Assistant text arrives only on `content.delta`, never on the
 *   `assistant_message` item events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { defaultScheduler, focusManager, notifyManager } from "@tanstack/react-query";
import {
  buildApprovalCard,
  formatDuration,
  formatStamp,
  queryKeys,
  TYPING_PAUSE_MS,
} from "@hercule/client-core";
import { buildMcpServerViews } from "@hercule/client-core/mcp-servers";
import { describeThreadServers } from "@hercule/client-core/mcp-servers/first-screen";
import { buildRunner } from "@hercule/client-core/threads/testing";
import type {
  Assistant,
  Input,
  ModelOption,
  Profile,
  Project,
  ProviderAccount,
  McpServer,
  Resource,
  Runner,
  Session,
  SessionRequest,
  TranscriptRow,
  Workspace,
} from "@hercule/contract";
import {
  APPROVAL_ANSWER_LABELS,
  buildSessionStreamTopic,
  buildSessionTapTopic,
  buildSubagentStreamTopic,
  buildSubagentTapTopic,
} from "@hercule/contract";
import {
  buildCatalogFields,
  buildErrorBody,
  buildMainProfile,
  fakeMainScrollGeometry,
  pickRow,
  readPageText,
  renderApp,
  stubApi,
  type Call,
  type FakeScrollGeometry,
  type Handler,
  type LiveStub,
} from "../../../../app/testing";
import {
  MCP_SERVERS,
  S_DATADOG,
  S_DOCS_URL,
  S_FIGMA,
  S_GITHUB,
  S_GRAFANA,
  S_LINEAR,
  S_NOTION,
  S_SENTRY_HOBBY,
  S_SENTRY_WORK,
  S_STRIPE,
  buildMcpServerRoutes,
  buildSessionServers,
  findServerConnection,
  openPlusMenu,
  openServersSubmenu,
  readSubmenuSwitches,
} from "../../../../app/testing-mcp-servers";
import {
  SESSION,
  SESSION_ID,
  ZONE,
  buildController,
  buildSession,
  buildSubagent,
} from "./-fixtures";

// Count the thread's description and the join of its servers without changing what they return:
// the provider builds each again only when its records change, so the counts show whether a
// transcript-only update makes the context it shares new.
vi.mock("@hercule/client-core/mcp-servers/first-screen", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@hercule/client-core/mcp-servers/first-screen")>();
  return { ...original, describeThreadServers: vi.fn(original.describeThreadServers) };
});
vi.mock("@hercule/client-core/mcp-servers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hercule/client-core/mcp-servers")>();
  return { ...original, buildMcpServerViews: vi.fn(original.buildMcpServerViews) };
});

/**
 * Fixtures for the composer tests:
 * - A Provider Account, a runner and a profile with `SESSION`'s ids,
 *   which the started thread's read-only fields and model menu read.
 * - A second account, runner and profile, which exist only to prove that
 *   they never show up in a started thread's read-only fields or its
 *   other-account groups.
 */
const buildProviderAccountSnapshot = (
  runnerId: string,
  identity: string,
  planLabel: string,
  models: ProviderAccount["snapshots"][number]["models"],
): ProviderAccount["snapshots"][number] => ({
  runnerId,
  harnessId: "claude-code/claude-code",
  probedAt: "2026-09-08T09:50:00.000Z",
  harnessVersion: "2.1.263",
  versionVerdict: "ok",
  auth: { status: "ok", identity, planLabel },
  models,
});

const SNAPSHOTS_STARTED = [
  buildProviderAccountSnapshot(SESSION.runnerId, "rogier@example.com", "Claude Max", [
    {
      slug: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      imageInput: { maxBytes: null },
      isDefault: true,
      options: [],
    },
    { slug: "claude-opus-5", name: "Claude Opus 5", imageInput: { maxBytes: null }, options: [] },
  ]),
];

const ACCOUNT_STARTED: ProviderAccount = {
  id: SESSION.providerAccountId,
  providerId: "anthropic/anthropic",
  kind: "subscription-per-machine",
  label: "personal",
  identity: "rogier@example.com",
  planLabel: "Claude Max",
  defaultHarnessId: "claude-code/claude-code",
  expiresAt: null,
  usage: [],
  failure: null,
  snapshots: SNAPSHOTS_STARTED,
  ...buildCatalogFields(SNAPSHOTS_STARTED),
  createdAt: "2026-09-08T09:00:00.000Z",
  updatedAt: "2026-09-08T09:00:00.000Z",
};

/**
 * The same descriptor `new.integration.test.tsx` uses, for the model option
 * tests. Only `ACCOUNT_OPTIONS` offers it, not
 * `ACCOUNT_STARTED`, so the tests that are not about options see a pill with
 * no options selector.
 */
const EFFORT: ModelOption = {
  id: "effort",
  label: "Reasoning effort",
  kind: "select",
  choices: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
  ],
  default: "medium",
};

/** The session's account, with `effort` offered on both of its models. */
const ACCOUNT_OPTIONS: ProviderAccount = {
  ...ACCOUNT_STARTED,
  snapshots: [
    buildProviderAccountSnapshot(SESSION.runnerId, "rogier@example.com", "Claude Max", [
      {
        slug: "claude-sonnet-5",
        name: "Claude Sonnet 5",
        imageInput: { maxBytes: null },
        isDefault: true,
        options: [EFFORT],
      },
      {
        slug: "claude-opus-5",
        name: "Claude Opus 5",
        imageInput: { maxBytes: null },
        options: [EFFORT],
      },
    ]),
  ],
};

const ACCOUNT_OTHER: ProviderAccount = {
  ...ACCOUNT_STARTED,
  id: "01a06d02-1000-7000-8000-000000000099",
  label: "work",
  identity: "work@example.com",
  planLabel: "Claude Pro",
  snapshots: [
    buildProviderAccountSnapshot(SESSION.runnerId, "work@example.com", "Claude Pro", [
      {
        slug: "claude-haiku-5",
        name: "Claude Haiku 5",
        imageInput: { maxBytes: null },
        isDefault: true,
        options: [],
      },
    ]),
  ],
};

const RUNNER_STARTED: Runner = {
  id: SESSION.runnerId,
  name: "moss",
  connectivity: "online",
  lifecycle: "active",
  reserved: false,
  version: "0.4.2",
  labels: [],
  // Claude Code and Codex installed, so the accounts of the tests are ready here.
  facts: buildRunner("", "").facts,
  metrics: null,
  diskUsage: null,
  problems: [],
  maxConcurrentSessions: 4,
  diskWatermarkBytes: 10 * 1024 * 1024 * 1024,
  lastSeenAt: "2026-09-08T09:50:00.000Z",
};

const RUNNER_OTHER: Runner = {
  ...RUNNER_STARTED,
  id: "01a06d02-3000-7000-8000-000000000099",
  name: "cove",
};

const PROFILE_STARTED: Profile = {
  id: SESSION.permissionProfileId,
  name: "unrestricted",
  grants: [],
  shipped: true,
  createdAt: "2026-09-08T09:00:00.000Z",
  updatedAt: "2026-09-08T09:00:00.000Z",
};

const PROFILE_OTHER: Profile = {
  ...PROFILE_STARTED,
  id: "01a06d02-2000-7000-8000-000000000099",
  name: "worker",
};

/**
 * Builds the stubbed controller routes for the app and for the thread of
 * `fixture`, with no subagents, the transcript `rows`, and the composer's
 * accounts, runners and profiles. `extra` is added over them.
 */
const buildThreadRoutes = (
  fixture: Session,
  rows: readonly TranscriptRow[],
  extra: Readonly<Record<string, Handler>> = {},
): Readonly<Record<string, Handler>> => {
  // The Model Profile holds the models of whichever accounts the test serves.
  const served = extra["GET /api/v1/provider-accounts"];
  const accounts =
    served !== undefined && "body" in served
      ? (served.body as readonly ProviderAccount[])
      : [ACCOUNT_STARTED, ACCOUNT_OTHER];
  return buildController(
    { session: fixture, subagents: [] },
    {
      [`GET /api/v1/sessions/${fixture.id}/transcript`]: { body: { items: rows } },
      "GET /api/v1/provider-accounts": { body: [ACCOUNT_STARTED, ACCOUNT_OTHER] },
      "GET /api/v1/model-profiles": { body: [buildMainProfile(accounts)] },
      "GET /api/v1/runners": { body: { items: [RUNNER_STARTED, RUNNER_OTHER] } },
      "GET /api/v1/profiles": { body: { items: [PROFILE_STARTED, PROFILE_OTHER] } },
      ...extra,
    },
  );
};

/**
 * Returns the click handler a button has now. Called later, it stands for a click that began on the
 * render this button came from, before the cache changed.
 */
const readClickHandler = (button: HTMLElement): (() => void) => {
  const key = Object.keys(button).find((each) => each.startsWith("__reactProps$"))!;
  return (button as unknown as Record<string, { onClick: () => void }>)[key]!.onClick;
};

const openApp = async (
  fixture: Session,
  rows: readonly TranscriptRow[],
  extra: Readonly<Record<string, Handler>> = {},
) => {
  const api = stubApi(buildThreadRoutes(fixture, rows, extra));
  const app = await renderApp({ path: `/threads/${fixture.id}`, api: api.fetch, token: "held" });
  return { ...app, api };
};

/**
 * Runs pending microtasks inside `act`, so the effects of a socket push are
 * visible.
 *
 * `StubSocket.push` delivers with `queueMicrotask` (see `deliver` in
 * `socket-stub.ts`), and the RPC stream decodes and dispatches a few fiber
 * yields after that. A push therefore needs a few microtask turns before its
 * effect (a re-render, a `requestAnimationFrame` request) can be seen.
 * Testing Library's `findBy*` and `waitFor` poll on a real timer, which never
 * fires while the fake clock is frozen, so those tests call this instead.
 */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

/** Pushes that the server `id` changed, once the thread holds the live topic. */
const pushServerChange = async (live: LiveStub, id: string): Promise<void> => {
  await waitFor(() => {
    expect(live.topics()).toContain("mcpServer");
  });
  act(() => {
    live.push("mcpServer", { _tag: "invalidate", ids: [id], kind: "updated" });
  });
};

/** Builds a `TranscriptRow` at `position`, with `at` copied from the event. */
const buildTranscriptRow = (position: number, event: TranscriptRow["event"]): TranscriptRow => ({
  position,
  at: event.at,
  event,
});

/**
 * Returns the element that holds one turn's whole answer: the prose blocks
 * and, while the agent is typing, the live tail next to them. `inside` can be
 * a block or the tail, because they are siblings in that element. Fails the
 * test when `inside` is neither a paragraph nor the live tail.
 */
const findAnswerArea = (inside: HTMLElement): HTMLElement => {
  const paragraph = inside.tagName === "SPAN" ? inside : inside.closest("p");
  expect(paragraph, "the answer is neither a paragraph nor the live tail").not.toBeNull();
  return paragraph!.parentElement as HTMLElement;
};

/**
 * Returns the 800px reading column that contains `inside`, and fails the test
 * when there is none. The markdown tests use it to check only the thread's
 * prose, not the header or the composer.
 */
const findProseColumn = (inside: HTMLElement): HTMLElement => {
  const column = inside.closest('[class*="max-w-[800px]"]');
  expect(column, "no 800px column ancestor found").not.toBeNull();
  return column as HTMLElement;
};

/** One event of a turn, before `buildTranscript` gives it a position in the log. */
type TurnEvent = TranscriptRow["event"];

/**
 * Builds a transcript from the given events, numbered in order. Each event
 * gets an id that matches its position. The screens under test never read
 * the event id: `mergeTranscript` sorts and de-duplicates by position.
 */
const buildTranscript = (...parts: ReadonlyArray<readonly TurnEvent[]>): TranscriptRow[] =>
  parts.flat().map((event, index) => buildTranscriptRow(index, { ...event, eventId: `e${index}` }));

/** Builds the event that starts a turn. */
const buildTurnStart = (turnId: string, at: string): TurnEvent[] => [
  { _tag: "turn.started", eventId: "", sessionId: SESSION_ID, at, turnId },
];

/** Builds the event that completes a turn. The screen needs it to show the turn's duration. */
const buildTurnCompletion = (
  turnId: string,
  at: string,
  state: "completed" | "failed" | "interrupted" = "completed",
): TurnEvent[] => [
  { _tag: "turn.completed", eventId: "", sessionId: SESSION_ID, at, turnId, state },
];

/**
 * Builds the user's message the way a transcript records one: started and
 * completed at the same time, with the text on both events. `detail` adds
 * fields to both events' detail, such as `steered` or `senderSessionId`.
 */
const buildUserMessage = (
  turnId: string,
  at: string,
  itemId: string,
  text: string,
  detail: Readonly<Record<string, unknown>> = {},
): TurnEvent[] => [
  {
    _tag: "item.started",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    kind: "user_message",
    detail: { text, ...detail },
  },
  {
    _tag: "item.completed",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    kind: "user_message",
    status: "completed",
    detail: { text, ...detail },
  },
];

/** Builds the text of an assistant message. Assistant text arrives only in this event. */
const buildAssistantTextDelta = (
  turnId: string,
  at: string,
  itemId: string,
  text: string,
): TurnEvent[] => [
  {
    _tag: "content.delta",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    streamKind: "assistant_text",
    delta: text,
  },
];

/** Builds an assistant message's start event. While the item is open, it is the last row. */
const buildAssistantStart = (turnId: string, at: string, itemId: string): TurnEvent[] => [
  {
    _tag: "item.started",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    kind: "assistant_message",
  },
];

/** Builds an assistant message's completion event. */
const buildAssistantCompletion = (turnId: string, at: string, itemId: string): TurnEvent[] => [
  {
    _tag: "item.completed",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    kind: "assistant_message",
    status: "completed",
  },
];

/** Builds a whole assistant message: its text, then its start and completion events. */
const buildAssistantMessage = (
  turnId: string,
  at: string,
  itemId: string,
  text: string,
): TurnEvent[] => [
  ...buildAssistantTextDelta(turnId, at, itemId, text),
  ...buildAssistantStart(turnId, at, itemId),
  ...buildAssistantCompletion(turnId, at, itemId),
];

/**
 * Builds a command item's start event. Its completion is a separate event,
 * which is missing while the command runs.
 */
const buildCommandStart = (
  turnId: string,
  at: string,
  itemId: string,
  detail: { readonly name: string; readonly input: { readonly command: string } },
): TurnEvent[] => [
  {
    _tag: "item.started",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    kind: "command_execution",
    detail,
  },
];

/** Builds a command item's completion event. */
const buildCommandCompletion = (
  turnId: string,
  at: string,
  itemId: string,
  detail: { readonly name: string; readonly input: { readonly command: string } },
): TurnEvent[] => [
  {
    _tag: "item.completed",
    eventId: "",
    sessionId: SESSION_ID,
    at,
    turnId,
    itemId,
    kind: "command_execution",
    status: "completed",
    detail,
  },
];

const USER_TEXT = "Show me some markdown";

/** Builds one completed turn: `userText` as the user's message, then `text` as the whole answer. */
const buildAnsweredTurn = (text: string, userText: string = USER_TEXT): TranscriptRow[] =>
  buildTranscript(
    buildTurnStart("t5", "2026-09-08T13:00:00.000Z"),
    buildUserMessage("t5", "2026-09-08T13:00:00.100Z", "u5", userText),
    buildAssistantMessage("t5", "2026-09-08T13:00:01.000Z", "a5", text),
    buildTurnCompletion("t5", "2026-09-08T13:00:02.000Z"),
  );

/** Opens a thread whose only turn has `text` as its answer, and returns the prose column. */
const openAnsweredThread = async (text: string): Promise<HTMLElement> => {
  await openApp(buildSession({ status: "idle" }), buildAnsweredTurn(text));
  return findProseColumn(await screen.findByText(USER_TEXT));
};

const TOOL_DETAIL = { name: "Bash", input: { command: "ls -la" } };
/** How `summarize` shows `TOOL_DETAIL`: the command, not the row's raw JSON. */
const TOOL_TARGET = "ls -la";

/**
 * Builds two completed turns. The first starts with a tool call, so it has a
 * divider to collapse and expand. The second has no tool items, so it has no
 * divider.
 */
const buildTwoCompletedTurns = (): TranscriptRow[] =>
  buildTranscript(
    buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
    buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
    // The tool starts before the answer's text and finishes between that text
    // and the assistant item's events, the way a real turn mixes them.
    buildCommandStart("t1", "2026-09-08T10:00:01.000Z", "tool1", TOOL_DETAIL),
    buildAssistantTextDelta("t1", "2026-09-08T10:00:02.000Z", "a1", "I'll look at the file."),
    buildCommandCompletion("t1", "2026-09-08T10:00:03.000Z", "tool1", TOOL_DETAIL),
    buildAssistantStart("t1", "2026-09-08T10:00:03.500Z", "a1"),
    buildAssistantCompletion("t1", "2026-09-08T10:00:03.600Z", "a1"),
    buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
    buildTurnStart("t2", "2026-09-08T10:01:00.000Z"),
    buildUserMessage("t2", "2026-09-08T10:01:00.100Z", "u2", "What about the tests?"),
    buildAssistantMessage("t2", "2026-09-08T10:01:01.000Z", "a2", "Added a test too."),
    buildTurnCompletion("t2", "2026-09-08T10:01:03.000Z"),
  );

describe("Thread: transcript", () => {
  it("renders each completed turn with its timestamp, the user bubble, the assistant text and a Worked-for divider for the turn with a tool item", async () => {
    const user = userEvent.setup();
    await openApp(buildSession({ status: "idle", title: "Thread s1" }), buildTwoCompletedTurns());

    // The user's message and the assistant's reply, both turns.
    const userBubble = await screen.findByText("Fix the login bug");
    // The 800px column holds both turns.
    const column = findProseColumn(userBubble);
    expect(column.contains(await screen.findByText("What about the tests?"))).toBe(true);
    expect(readPageText()).toContain("I'll look at the file.");
    expect(readPageText()).toContain("What about the tests?");
    expect(readPageText()).toContain("Added a test too.");

    // Each turn has its own timestamp line in mono.
    const stamp1 = formatStamp(new Date("2026-09-08T10:00:00.000Z"), ZONE)!;
    const stamp2 = formatStamp(new Date("2026-09-08T10:01:00.000Z"), ZONE)!;
    expect(readPageText()).toContain(stamp1);
    expect(readPageText()).toContain(stamp2);

    // Turn 1 has a tool item, so it has a collapsed Worked-for divider.
    const divider = await screen.findByRole("button", { name: /worked for/i });
    expect(readPageText(divider)).toBe(`Worked for ${formatDuration(5000)}›`);
    // The tool item's line is not shown until the divider opens.
    expect(readPageText()).not.toContain(TOOL_TARGET);

    await user.click(divider);
    await waitFor(() => {
      expect(readPageText()).toContain(`command · ${TOOL_TARGET} · completed`);
    });

    // Turn 2 has no tool items at all, so it has no divider.
    expect(screen.queryAllByRole("button", { name: /worked for/i })).toHaveLength(1);
  });

  it("lists a todo list's steps under its line when the divider opens, each with the mark of its status", async () => {
    const user = userEvent.setup();
    const steps = (done: number) =>
      ["Find the cause", "Write the test", "Fix the bug"].map((text, index) => ({
        text,
        status: index < done ? "completed" : index === done ? "in_progress" : "pending",
      }));
    const todo = (_tag: "item.started" | "item.updated", at: string, done: number): TurnEvent[] => [
      {
        _tag,
        eventId: "",
        sessionId: SESSION_ID,
        at,
        turnId: "t1",
        itemId: "todo",
        kind: "todo_list",
        detail: { steps: steps(done) },
      },
    ];
    await openApp(
      buildSession({ status: "idle", title: "Thread s1" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        todo("item.started", "2026-09-08T10:00:01.000Z", 0),
        todo("item.updated", "2026-09-08T10:00:02.000Z", 1),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    await user.click(await screen.findByRole("button", { name: /worked for/i }));

    const line = await screen.findByText("tasks · 1/3 · Write the test", {
      exact: false,
    });
    const items = within(line.closest("li")!).getAllByRole("listitem");
    expect(
      items.map((item) => [
        within(item).getByRole("img").getAttribute("aria-label"),
        item.textContent,
      ]),
    ).toEqual([
      ["Completed", "●Find the cause"],
      ["In progress", "◐Write the test"],
      ["Pending", "○Fix the bug"],
    ]);
  });

  it("shows an earlier turn with no turn.completed as cut short, never as 0s or as still running", async () => {
    // Turn 1 starts a tool call and is cut off (no item.completed, no
    // turn.completed). Then turn 2 starts and finishes normally.
    const abandonedThenCompleted: TranscriptRow[] = [
      buildTranscriptRow(0, {
        _tag: "turn.started",
        eventId: "e0",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.000Z",
        turnId: "t1",
      }),
      buildTranscriptRow(1, {
        _tag: "item.started",
        eventId: "e1",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.100Z",
        turnId: "t1",
        itemId: "u1",
        kind: "user_message",
        detail: { text: "Fix the login bug" },
      }),
      buildTranscriptRow(2, {
        _tag: "item.started",
        eventId: "e2",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:01.000Z",
        turnId: "t1",
        itemId: "tool1",
        kind: "command_execution",
        detail: TOOL_DETAIL,
      }),
      // No item.completed for tool1, no turn.completed for t1: abandoned.
      buildTranscriptRow(3, {
        _tag: "turn.started",
        eventId: "e3",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:00.000Z",
        turnId: "t2",
      }),
      buildTranscriptRow(4, {
        _tag: "item.started",
        eventId: "e4",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:00.100Z",
        turnId: "t2",
        itemId: "u2",
        kind: "user_message",
        detail: { text: "Try again" },
      }),
      buildTranscriptRow(5, {
        _tag: "turn.completed",
        eventId: "e5",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:05.000Z",
        turnId: "t2",
        state: "completed",
      }),
    ];
    await openApp(buildSession({ status: "idle" }), abandonedThenCompleted);

    const divider = await screen.findByRole("button", { name: /^Cut short$/ });
    expect(readPageText(divider)).toBe("Cut short›");
    // Finished, not still running: no shimmer and no live color.
    expect(divider.className).not.toContain("hercule-thread-shimmer");
    expect(divider.className).not.toContain("text-live");
  });

  it.each([
    ["interrupted", "Stopped after"],
    ["failed", "Failed after"],
  ] as const)("shows a turn that ended %s as %s its duration", async (state, words) => {
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        buildCommandStart("t1", "2026-09-08T10:00:01.000Z", "tool1", TOOL_DETAIL),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z", state),
      ),
    );

    const divider = await screen.findByRole("button", { name: new RegExp(`^${words}`) });
    expect(readPageText(divider)).toBe(`${words} ${formatDuration(5000)}›`);
  });

  // An ending that is not shown is a silent ending: a turn that was stopped
  // or failed before it used a tool still says so, as plain text, because it
  // has no items to open.
  it.each([
    ["interrupted", "Stopped after"],
    ["failed", "Failed after"],
  ] as const)(
    "shows a turn with no tool items that ended %s as %s its duration",
    async (state, words) => {
      await openApp(
        buildSession({ status: "idle" }),
        buildTranscript(
          buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
          buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
          buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z", state),
        ),
      );

      const divider = await screen.findByText(`${words} ${formatDuration(5000)}`);
      expect(divider.closest("button")).toBeNull();
    },
  );

  it("shows no divider under a completed turn with no tool items", async () => {
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    await screen.findAllByText("Fix the login bug");
    expect(screen.queryByText(/^Worked for/)).toBeNull();
  });

  it("shows the error of a thread that failed to start, with the command as inline code", async () => {
    const command = "hercule runner install-harness r1 --harness claude-code/claude-code";
    await openApp(buildSession({ status: "exited" }), [
      buildTranscriptRow(0, {
        _tag: "runtime.error",
        eventId: "e0",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.000Z",
        class: "HarnessNotInstalled",
        message: `Claude Code is not installed on this runner. Install it with: \`${command}\``,
      }),
    ]);

    const note = (await screen.findByText(/is not installed on this runner/)).closest("p")!;
    expect(note.querySelector("code")?.textContent).toBe(command);
    expect(note.textContent).toBe(
      `Error: Claude Code is not installed on this runner. Install it with: ${command}`,
    );
    // No turn ever began, so nothing else is drawn for the failure.
    expect(screen.queryByText(/^Cut short$/)).toBeNull();
  });

  it("shows an error and a warning inside the turn they fell in, above its ending", async () => {
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        [
          {
            _tag: "runtime.warning",
            eventId: "",
            sessionId: SESSION_ID,
            at: "2026-09-08T10:00:01.000Z",
            turnId: "t1",
            message: "Retrying the request.",
          },
          {
            _tag: "runtime.error",
            eventId: "",
            sessionId: SESSION_ID,
            at: "2026-09-08T10:00:02.000Z",
            turnId: "t1",
            class: "context_window_exceeded",
            message: "The context window is full.",
          },
        ],
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z", "failed"),
      ),
    );

    const warning = await screen.findByText(/Retrying the request\./);
    const error = await screen.findByText(/The context window is full\./);
    const ending = await screen.findByText(`Failed after ${formatDuration(5000)}`);
    expect(warning.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(error.compareDocumentPosition(ending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("leaves out the target of a tool item that reported none, so no separator is doubled", async () => {
    const user = userEvent.setup();
    // An item that started with no detail has an empty target.
    const startWithoutDetail: TurnEvent[] = [
      {
        _tag: "item.started",
        eventId: "",
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:01.000Z",
        turnId: "t1",
        itemId: "tool1",
        kind: "command_execution",
      },
    ];
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        startWithoutDetail,
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    await user.click(await screen.findByRole("button", { name: /^Worked for/ }));
    expect(readPageText()).toContain("command · running");
    expect(readPageText()).not.toContain("· ·");
  });

  it("opens a compaction's line to the summary the harness wrote, and no other line", async () => {
    const user = userEvent.setup();
    const summary = "The user asked for a login fix.";
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        buildCommandStart("t1", "2026-09-08T10:00:01.000Z", "tool1", {
          name: "Bash",
          input: { command: "pnpm test" },
        }),
        [
          {
            _tag: "item.started",
            eventId: "",
            sessionId: SESSION_ID,
            at: "2026-09-08T10:00:02.000Z",
            turnId: "t1",
            itemId: "compaction1",
            kind: "context_compaction",
          },
          {
            _tag: "item.completed",
            eventId: "",
            sessionId: SESSION_ID,
            at: "2026-09-08T10:00:03.000Z",
            turnId: "t1",
            itemId: "compaction1",
            kind: "context_compaction",
            status: "completed",
            detail: { trigger: "auto", tokensBefore: 182_000, tokensAfter: 31_000, summary },
          },
        ],
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    await user.click(await screen.findByRole("button", { name: /^Worked for/ }));
    const line = screen.getByText(/^compaction · 182k → 31k tokens \(auto\) · completed/);
    const disclosure = line.closest("details")!;
    expect(disclosure.open).toBe(false);
    // A closed line mounts no summary.
    expect(screen.queryByText(summary)).toBeNull();

    await user.click(line);
    expect(disclosure.open).toBe(true);
    expect(await within(disclosure).findByText(summary)).toBeTruthy();

    expect(screen.getByText(/^command · /).closest("details")).toBeNull();
  });

  /** Returns the rows of a reasoning item that thought `text`: its start, its text and its completion, all at `at`. */
  const buildReasoning = (itemId: string, at: string, text: string): TurnEvent[] => {
    const envelope = { eventId: "", sessionId: SESSION_ID, at, turnId: "t1", itemId };
    return [
      { _tag: "item.started", ...envelope, kind: "reasoning" },
      { _tag: "content.delta", ...envelope, streamKind: "reasoning_text", delta: text },
      { _tag: "item.completed", ...envelope, kind: "reasoning", status: "completed" },
    ];
  };

  it("opens a turn that only reasoned straight to what the agent thought, as Markdown", async () => {
    const user = userEvent.setup();
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        buildReasoning(
          "r1",
          "2026-09-08T10:00:01.000Z",
          "**Plan**\n\nRead `auth.ts` first.\n\n```ts",
        ),
        buildReasoning("r2", "2026-09-08T10:00:02.000Z", "Then **commit**."),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    await user.click(await screen.findByRole("button", { name: /^Worked for/ }));

    const box = screen.getByRole("region", { name: "Reasoning" });
    expect(within(box).getByText("Plan").tagName).toBe("STRONG");
    expect(within(box).getByText("auth.ts").tagName).toBe("CODE");
    // Each item is Markdown of its own, so the first one's open fence ends with it.
    expect(within(box).getByText("commit").tagName).toBe("STRONG");
    // No list stands between the divider and the text.
    expect(screen.queryByText(/^reasoning · /)).toBeNull();
  });

  it("opens a reasoning line of a mixed turn to what the agent thought, closed at first", async () => {
    const user = userEvent.setup();
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        buildReasoning("r1", "2026-09-08T10:00:01.000Z", "Check the **tests**."),
        buildCommandStart("t1", "2026-09-08T10:00:02.000Z", "tool1", {
          name: "Bash",
          input: { command: "pnpm test" },
        }),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    await user.click(await screen.findByRole("button", { name: /^Worked for/ }));
    const disclosure = screen.getByText(/^reasoning · completed/).closest("details")!;
    expect(disclosure.open).toBe(false);
    // A closed line parses no Markdown.
    expect(screen.queryByRole("region", { name: "Reasoning" })).toBeNull();

    await user.click(screen.getByText(/^reasoning · completed/));
    expect(disclosure.open).toBe(true);
    const box = await within(disclosure).findByRole("region", { name: "Reasoning" });
    expect(within(box).getByText("tests").tagName).toBe("STRONG");
  });
});

describe("Thread: the live turn", () => {
  const buildLiveTurnRows = (): TranscriptRow[] =>
    buildTranscript(
      buildTurnStart("t3", "2026-09-08T11:00:00.000Z"),
      buildUserMessage("t3", "2026-09-08T11:00:00.100Z", "u3", "Run the tests"),
      // No completion for tool3, and no turn.completed: the turn is live.
      buildCommandStart("t3", "2026-09-08T11:00:01.000Z", "tool3", {
        name: "Bash",
        input: { command: "pnpm test" },
      }),
    );

  /**
   * Advances the frozen fake clock in small steps, running microtasks after
   * each step, until `predicate` returns true. Fails after `maxSteps` steps.
   *
   * Some work, such as the live socket connecting, needs both microtasks and
   * a timer tick or two. A frozen clock never provides the timer ticks by
   * itself.
   */
  const pumpUntil = async (predicate: () => boolean, stepMs = 20, maxSteps = 50): Promise<void> => {
    for (let i = 0; i < maxSteps; i++) {
      await settle();
      if (predicate()) return;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(stepMs);
      });
    }
    throw new Error("condition never became true");
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows Working for, counting up every second, with the shimmer class and the running item marked", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T11:00:03.000Z")); // 3s after turn.started

    const busy = buildSession({ status: "busy", lastActivityAt: "2026-09-08T11:00:01.000Z" });
    await openApp(busy, buildLiveTurnRows());
    await settle();

    const divider = screen.getByRole("button", { name: /^Working for 3s$/ });
    expect(divider.className).toContain("hercule-thread-shimmer");

    // The running tool item's line shows once the divider is opened (it is
    // collapsed by default). The test uses `fireEvent`, not
    // `userEvent`, because userEvent's internal delays hang on a frozen fake
    // clock.
    fireEvent.click(divider);
    await settle();
    expect(readPageText()).toContain("command · pnpm test · running");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await settle();
    screen.getByRole("button", { name: /^Working for 4s$/ });
  });

  it("keeps the shimmer class under prefers-reduced-motion, because the stylesheet handles that case", async () => {
    // In `@hercule/ui`, `.hercule-thread-shimmer` has a
    // `@media (prefers-reduced-motion: reduce)` rule that stops the sweep and
    // keeps the live color. There is deliberately no JavaScript copy of that
    // rule, so the divider has the same class either way. jsdom cannot check
    // whether the sweep actually stops; that needs a manual check.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T11:00:03.000Z"));
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));

    const busy = buildSession({ status: "busy", lastActivityAt: "2026-09-08T11:00:01.000Z" });
    await openApp(busy, buildLiveTurnRows());
    await settle();

    const divider = screen.getByRole("button", { name: /^Working for 3s$/ });
    expect(divider.className).toContain("hercule-thread-shimmer");
  });

  it("shows an unfinished last turn as running while the session still reads idle from before the turn started", async () => {
    // The turn's rows arrive over the stream at once; the session's move to
    // busy arrives in a read after them. The turn must not flash "Cut short".
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T11:00:03.000Z"));

    const idle = buildSession({ status: "idle", lastActivityAt: "2026-09-08T10:59:00.000Z" });
    await openApp(idle, buildLiveTurnRows());
    await settle();

    screen.getByRole("button", { name: /^Working for 3s$/ });
    expect(screen.queryByRole("button", { name: /^Cut short$/ })).toBeNull();
  });

  it("shows an unfinished last turn on a session that runs no harness as finished, with no shimmer and no counting", async () => {
    // A runner that died mid-turn leaves no `turn.completed` row behind, so
    // the rows alone still look live. The session's status shows that the
    // turn is over.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T11:00:03.000Z"));

    const exited = buildSession({
      status: "exited",
      exitedAt: "2026-09-08T11:00:02.000Z",
      lastActivityAt: "2026-09-08T11:00:01.000Z",
    });
    await openApp(exited, buildLiveTurnRows());
    await settle();

    const divider = screen.getByRole("button", { name: /^Cut short$/ });
    expect(divider.className).not.toContain("hercule-thread-shimmer");

    // Nothing counts up: a minute later the divider shows the same text.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await settle();
    screen.getByRole("button", { name: /^Cut short$/ });
    expect(screen.queryByRole("button", { name: /Working for/ })).toBeNull();
  });

  it("switches the divider to Worked for once turn.completed arrives on :stream", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T11:00:03.000Z"));

    const busy = buildSession({ status: "busy", lastActivityAt: "2026-09-08T11:00:01.000Z" });
    const { live } = await openApp(busy, buildLiveTurnRows());
    await settle();

    // The divider is live and counting. The exact number of seconds depends
    // on how long the subscription below takes, and the counting test above
    // already checks it. Here it only matters that the divider shows
    // "Working for" before the turn completes.
    screen.getByRole("button", { name: /^Working for \d+s$/ });

    await pumpUntil(() => live.topics().includes(buildSessionStreamTopic(SESSION_ID)));
    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: [
          buildTranscriptRow(4, {
            _tag: "item.completed",
            eventId: "e4",
            sessionId: SESSION_ID,
            at: "2026-09-08T11:00:04.000Z",
            turnId: "t3",
            itemId: "tool3",
            kind: "command_execution",
            status: "completed",
            detail: { name: "Bash", input: { command: "pnpm test" } },
          }),
          buildTranscriptRow(5, {
            _tag: "turn.completed",
            eventId: "e5",
            sessionId: SESSION_ID,
            at: "2026-09-08T11:00:05.000Z",
            turnId: "t3",
            state: "completed",
          }),
        ],
        cursor: "5",
      });
    });

    const workedFor = new RegExp(`^Worked for ${formatDuration(5000)}$`);
    await pumpUntil(() => screen.queryByRole("button", { name: workedFor }) !== null);
    screen.getByRole("button", { name: workedFor });
  });
});

describe("Thread: token tap", () => {
  const TAP = buildSessionTapTopic(SESSION_ID);
  const STREAM = buildSessionStreamTopic(SESSION_ID);

  // The turn t4 has started and the user's message is in, but the assistant
  // message a4 has not started yet. Most tests start it on the stream after
  // the page subscribes to the tap (`startAssistantMessage`), so its tail
  // holds every tap sent for it.
  const buildOpenTurnRows = (): TranscriptRow[] =>
    buildTranscript(
      buildTurnStart("t4", "2026-09-08T12:00:00.000Z"),
      buildUserMessage("t4", "2026-09-08T12:00:00.100Z", "u4", "Say hi"),
    );

  /** Builds the row that starts the assistant message a4 at `position`. */
  const buildAssistantStartRow = (position: number): TranscriptRow =>
    buildTranscriptRow(position, {
      _tag: "item.started",
      eventId: `e${position}`,
      sessionId: SESSION_ID,
      at: "2026-09-08T12:00:00.200Z",
      turnId: "t4",
      itemId: "a4",
      kind: "assistant_message",
    });

  /** Builds a stored `assistant_text` row for a4 at `position`. */
  const buildAssistantTextRow = (position: number, text: string): TranscriptRow =>
    buildTranscriptRow(position, {
      _tag: "content.delta",
      eventId: `e${position}`,
      sessionId: SESSION_ID,
      at: "2026-09-08T12:00:01.000Z",
      turnId: "t4",
      itemId: "a4",
      streamKind: "assistant_text",
      delta: text,
    });

  /** Builds the row that completes a4 at `position`. */
  const buildAssistantCompletionRow = (position: number): TranscriptRow =>
    buildTranscriptRow(position, {
      _tag: "item.completed",
      eventId: `e${position}`,
      sessionId: SESSION_ID,
      at: "2026-09-08T12:00:01.100Z",
      turnId: "t4",
      itemId: "a4",
      kind: "assistant_message",
      status: "completed",
    });

  /** Sends one `assistant_text` tap delta for a4. */
  const pushAssistantTap = (live: LiveStub, delta: string) => {
    act(() => {
      live.push(TAP, {
        _tag: "delta",
        items: [{ turnId: "t4", itemId: "a4", streamKind: "assistant_text", delta }],
      });
    });
  };

  /** Delivers `rows` on the stream, with the last row's position as the cursor. */
  const pushRows = (live: LiveStub, rows: readonly TranscriptRow[]) => {
    act(() => {
      live.push(STREAM, { _tag: "delta", items: rows, cursor: String(rows.at(-1)!.position) });
    });
  };

  /**
   * Waits until the page subscribes to the tap and the stream, then sends the
   * stream's replay with no rows in it. The controller answers every stream
   * subscription with the rows written after its cursor first, even when
   * there are none, so the rows pushed after the replay are live rows.
   */
  const replayNothingOnceSubscribed = async (live: LiveStub) => {
    await waitFor(() => {
      expect(live.topics()).toEqual(expect.arrayContaining([TAP, STREAM]));
    });
    act(() => {
      live.push(STREAM, { _tag: "delta", items: [], cursor: live.readCursor(STREAM) });
    });
    await settle();
  };

  /**
   * Waits until the page subscribes to the tap and the stream, then delivers
   * the row that starts a4 at `position`, after an empty replay. a4 starts
   * while the tap is subscribed, so its tail is shown.
   */
  const startAssistantMessage = async (live: LiveStub, position = 3) => {
    await replayNothingOnceSubscribed(live);
    pushRows(live, [buildAssistantStartRow(position)]);
    await settle();
  };

  /**
   * Replaces `requestAnimationFrame` with a stub that records every request
   * and never fires by itself. Returns the stub as `raf`, and `runFrame`,
   * which runs every callback queued so far once, the way a browser runs all
   * callbacks registered since the last frame.
   */
  const stubFrames = () => {
    const queue: FrameRequestCallback[] = [];
    const raf = vi.fn((cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const runFrame = () => {
      const callbacks = queue.splice(0, queue.length);
      act(() => {
        for (const cb of callbacks) cb(performance.now());
      });
    };
    return { raf, runFrame };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows concatenated tap deltas for the open item after one frame, batching N deltas into one requestAnimationFrame request", async () => {
    const { raf, runFrame } = stubFrames();
    const busy = buildSession({ status: "busy" });
    const { live } = await openApp(busy, buildOpenTurnRows());
    await startAssistantMessage(live);

    pushAssistantTap(live, "Hel");
    await settle();
    pushAssistantTap(live, "lo");
    await settle();

    // Two deltas, but only one frame request.
    expect(raf).toHaveBeenCalledTimes(1);
    // Nothing is written to the DOM before the frame runs.
    expect(screen.queryByText(/Hello/)).toBeNull();

    runFrame();

    await screen.findByText("Hello");
  });

  it("shows the taps that arrive before their item's row starts the item", async () => {
    // A tap is sent straight to the socket, and a row only after it is
    // stored, so an item's first taps can arrive before its `item.started`
    // row. They are kept and shown once the row makes the item the open one.
    const { runFrame } = stubFrames();
    const { live } = await openApp(buildSession({ status: "busy" }), buildOpenTurnRows());
    await replayNothingOnceSubscribed(live);

    pushAssistantTap(live, "Early");
    await settle();
    runFrame();
    expect(screen.queryByText("Early")).toBeNull();

    pushRows(live, [buildAssistantStartRow(3)]);

    await screen.findByText("Early");
  });

  it("renders the live tail next to the finished prose, not inside it", async () => {
    // A turn can hold any number of assistant messages (spec 06 section 6.2).
    // The saved text ends with a3, and the open item a4 is a new message. The
    // finished text is its own block and the tail is the span after it, so
    // the layout makes the break between them. No separator is added to the
    // text.
    const { runFrame } = stubFrames();
    const withEarlier = [
      ...buildOpenTurnRows(),
      buildTranscriptRow(3, {
        _tag: "content.delta",
        eventId: "e3",
        sessionId: SESSION_ID,
        at: "2026-09-08T12:00:00.150Z",
        turnId: "t4",
        itemId: "a3",
        streamKind: "assistant_text",
        delta: "First answer.",
      }),
      buildTranscriptRow(4, {
        _tag: "item.completed",
        eventId: "e4",
        sessionId: SESSION_ID,
        at: "2026-09-08T12:00:00.160Z",
        turnId: "t4",
        itemId: "a3",
        kind: "assistant_message",
        status: "completed",
      }),
    ];
    const { live } = await openApp(buildSession({ status: "busy" }), withEarlier);
    await startAssistantMessage(live, 5);
    const answer = findAnswerArea(await screen.findByText(/First answer\./));

    pushAssistantTap(live, "Second");
    await settle();
    runFrame();

    // The finished prose is the paragraph. The tail is the span next to it,
    // and holds exactly what the agent has typed so far.
    expect(answer.querySelector("p")?.textContent).toBe("First answer.");
    expect(answer.querySelector("span")?.textContent).toBe("Second");

    // A later flush for the same item keeps filling the same span.
    pushAssistantTap(live, " answer.");
    await settle();
    runFrame();

    expect(answer.querySelector("p")?.textContent).toBe("First answer.");
    expect(answer.querySelector("span")?.textContent).toBe("Second answer.");
  });

  it("never shows a reasoning or command-output tap for the open item as the assistant's answer", async () => {
    // The open item (a4) is an `assistant_message`. A `reasoning_text` or
    // `command_output` delta for it is never part of the answer, so it is
    // dropped instead of shown where the answer renders.
    const { runFrame } = stubFrames();
    const busy = buildSession({ status: "busy" });
    const { live } = await openApp(busy, buildOpenTurnRows());
    await startAssistantMessage(live);

    act(() => {
      live.push(TAP, {
        _tag: "delta",
        items: [
          { turnId: "t4", itemId: "a4", streamKind: "reasoning_text", delta: "thinking…" },
          { turnId: "t4", itemId: "a4", streamKind: "command_output", delta: "$ ls" },
          { turnId: "t4", itemId: "a4", streamKind: "assistant_text", delta: "Hi" },
        ],
      });
    });
    await settle();
    runFrame();

    // The answer's own text in the same delivery shows, so the tail is live.
    expect(findAnswerArea(await screen.findByText("Hi")).textContent).toBe("Hi");
    expect(screen.queryByText(/thinking/)).toBeNull();
    expect(screen.queryByText(/\$ ls/)).toBeNull();
  });

  it("replaces the tail with the coalesced :stream row, and ignores later taps for the completed item", async () => {
    const { runFrame } = stubFrames();
    const busy = buildSession({ status: "busy" });
    const { live } = await openApp(busy, buildOpenTurnRows());
    await startAssistantMessage(live);

    pushAssistantTap(live, "Hello ");
    await settle();
    pushAssistantTap(live, "world");
    await settle();
    runFrame();
    await screen.findByText("Hello world");

    // Coalescing flushes a row when an item completes, so the row and the
    // item's completion arrive together. The row holds the text the tail
    // held, so the text shows once, as prose. The completion ends the item as
    // the open one, so a later tap for it has no effect. Spec 04 §Streaming
    // deltas are coalesced owns the rule.
    pushRows(live, [buildAssistantTextRow(4, "Hello world"), buildAssistantCompletionRow(5)]);

    const answer = findAnswerArea(await screen.findByText("Hello world", { selector: "p" }));
    expect(answer.textContent).toBe("Hello world");

    pushAssistantTap(live, "!!!");
    await settle();
    runFrame();

    // A later tap delta for the item that the row already covers changes
    // nothing: the answer's whole text, including the tail, is unchanged.
    expect(answer.textContent).toBe("Hello world");
  });

  it("removes a coalesced :stream row's text from a still-open item's tail, and keeps showing the taps after it", async () => {
    // The store also flushes a `content.delta` row once 4KB of deltas build
    // up, while the item is still open. Taps arrive before the row that holds
    // their text, so when the row lands the tail holds the row's text and
    // some text after it. The row's text leaves the tail and shows as prose;
    // the rest stays in the tail. Any answer longer than 4KB goes through
    // this path. Spec 04 §Streaming deltas are coalesced owns the rule.
    const { runFrame } = stubFrames();
    const busy = buildSession({ status: "busy" });
    const { live } = await openApp(busy, buildOpenTurnRows());
    await startAssistantMessage(live);

    pushAssistantTap(live, "Hello world, ag");
    await settle();
    runFrame();
    await screen.findByText("Hello world, ag");

    // The flush row alone: no `item.completed`, so a4 is still the open item.
    pushRows(live, [buildAssistantTextRow(4, "Hello world")]);

    const answer = findAnswerArea(await screen.findByText("Hello world", { selector: "p" }));
    expect(answer.querySelector("span")?.textContent).toBe(", ag");

    pushAssistantTap(live, "ain");
    await settle();
    runFrame();

    // The row's text, then the taps that came after it. The text that the
    // row took over from the tail is not repeated.
    expect(answer.textContent).toBe("Hello world, again");
  });

  it("leaves the open item's tail alone when a :stream row for a different item arrives", async () => {
    // A tool item started earlier and is still running when the assistant
    // item a4 starts streaming. a4 started later, so `findOpenItem` returns
    // a4 as the open item.
    const rowsWithEarlierTool: TranscriptRow[] = [
      ...buildOpenTurnRows(),
      buildTranscriptRow(3, {
        _tag: "item.started",
        eventId: "e3",
        sessionId: SESSION_ID,
        at: "2026-09-08T12:00:00.150Z",
        turnId: "t4",
        itemId: "tool0",
        kind: "command_execution",
        detail: { name: "Bash", input: { command: "pnpm test" } },
      }),
    ];
    const { runFrame } = stubFrames();
    const busy = buildSession({ status: "busy" });
    const { live } = await openApp(busy, rowsWithEarlierTool);
    await startAssistantMessage(live, 4);

    pushAssistantTap(live, "Hello");
    await settle();
    runFrame();
    const answer = findAnswerArea(await screen.findByText("Hello"));

    // tool0's completion is a row for a different item, so a4 stays open.
    pushRows(live, [
      buildTranscriptRow(5, {
        _tag: "item.completed",
        eventId: "e5",
        sessionId: SESSION_ID,
        at: "2026-09-08T12:00:01.000Z",
        turnId: "t4",
        itemId: "tool0",
        kind: "command_execution",
        status: "completed",
        detail: { name: "Bash", input: { command: "pnpm test" } },
      }),
    ]);
    await settle();

    // Unchanged, because the row was not about the open item's text.
    expect(answer.textContent).toBe("Hello");
  });

  it("paints no tail for an item already open at mount, and shows its text when its rows land", async () => {
    // a4 started before the page subscribed to the tap, so the taps sent
    // before then are lost and its tail could not be lined up with its rows.
    // Its taps are ignored until it completes, and its text shows from the
    // rows alone.
    const { runFrame } = stubFrames();
    const openAtMount = [...buildOpenTurnRows(), buildAssistantStartRow(3)];
    const { live } = await openApp(buildSession({ status: "busy" }), openAtMount);
    await replayNothingOnceSubscribed(live);
    const column = findProseColumn(await screen.findByText("Say hi"));

    pushAssistantTap(live, "lo world");
    await settle();
    runFrame();
    expect(readPageText(column)).not.toContain("lo world");

    pushRows(live, [buildAssistantTextRow(4, "Hello world")]);
    const answer = findAnswerArea(await screen.findByText("Hello world", { selector: "p" }));

    pushAssistantTap(live, ", again");
    await settle();
    runFrame();
    expect(answer.textContent).toBe("Hello world");

    pushRows(live, [buildAssistantTextRow(5, ", again"), buildAssistantCompletionRow(6)]);

    await waitFor(() => {
      expect(answer.textContent).toBe("Hello world, again");
    });
  });

  it("paints no tail for an item that started in the stream's replay, and shows its text when its rows land", async () => {
    // a4 started after the transcript was read and before the page
    // subscribed, so its start row arrives in the replay and the taps sent
    // before the tap was subscribed are lost. Its taps are ignored until it
    // completes, and its text shows from the rows alone.
    const { runFrame } = stubFrames();
    const { live } = await openApp(buildSession({ status: "busy" }), buildOpenTurnRows());
    await waitFor(() => {
      expect(live.topics()).toEqual(expect.arrayContaining([TAP, STREAM]));
    });
    const column = findProseColumn(await screen.findByText("Say hi"));

    pushRows(live, [buildAssistantStartRow(3)]);
    await settle();
    pushAssistantTap(live, "lo world");
    // The cache tells React about new rows in a zero-delay timer. Waiting for
    // it lets the render that makes a4 the open item happen before the frame.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    runFrame();
    expect(readPageText(column)).not.toContain("lo world");

    pushRows(live, [buildAssistantTextRow(4, "Hello world"), buildAssistantCompletionRow(5)]);

    const answer = findAnswerArea(await screen.findByText("Hello world", { selector: "p" }));
    expect(answer.textContent).toBe("Hello world");
  });

  it("keeps a landed row's text in the tail until the render that shows the row", async () => {
    const { runFrame } = stubFrames();
    const { live, queryClient } = await openApp(
      buildSession({ status: "busy" }),
      buildOpenTurnRows(),
    );
    await startAssistantMessage(live);
    const column = findProseColumn(await screen.findByText("Say hi"));
    pushAssistantTap(live, "Hello world");
    await settle();
    runFrame();
    expect(readPageText(column)).toContain("Hello world");

    // Hold back the cache's notifications to React, so the row below is in
    // the cache but not on the screen, as it is for the moment between the
    // two. A tap's frame in that moment must not paint the tail without the
    // row's text, which would make the text vanish for a frame.
    const held: Array<() => void> = [];
    notifyManager.setScheduler((callback) => {
      held.push(callback);
    });
    try {
      pushAssistantTap(live, ", again");
      pushRows(live, [buildAssistantTextRow(4, "Hello world")]);
      await settle();
      const cached = queryClient.getQueryData<TranscriptRow[]>(queryKeys.transcript(SESSION_ID));
      expect(cached?.at(-1)?.position).toBe(4);
      runFrame();
      expect(readPageText(column)).toContain("Hello world");
    } finally {
      notifyManager.setScheduler(defaultScheduler);
    }

    act(() => {
      for (const callback of held.splice(0)) callback();
    });
    const answer = findAnswerArea(await screen.findByText("Hello world", { selector: "p" }));
    expect(answer.textContent).toBe("Hello world, again");
  });

  it("unsubscribes from the tap and clears the tail when the stream becomes unreadable", async () => {
    const { runFrame } = stubFrames();
    const { live } = await openApp(buildSession({ status: "busy" }), buildOpenTurnRows());
    await startAssistantMessage(live);
    pushAssistantTap(live, "half a paragraph");
    await settle();
    runFrame();
    await screen.findByText("half a paragraph");

    act(() => {
      live.push(STREAM, { _tag: "from-the-future" });
    });

    // No row will ever take this text from the tail, so it must not stay painted.
    await waitFor(() => {
      expect(screen.queryByText("half a paragraph")).toBeNull();
    });
    // Unsubscribing returns at once, but the Interrupt frame that ends the
    // subscription is sent by a forked fiber a moment later.
    await waitFor(() => {
      expect(live.topics()).not.toContain(TAP);
      expect(live.topics()).not.toContain(STREAM);
    });
  });

  it("refetches the transcript and shows the refetched rows when the live overlay reports reset", async () => {
    const { runFrame } = stubFrames();
    const busy = buildSession({ status: "busy" });
    let transcriptCalls = 0;
    const REFETCHED: TranscriptRow[] = [
      ...buildOpenTurnRows(),
      buildAssistantStartRow(3),
      buildAssistantTextRow(4, "Hi there, refetched."),
    ];
    const { live } = await openApp(busy, buildOpenTurnRows(), {
      [`GET /api/v1/sessions/${SESSION_ID}/transcript`]: () => {
        transcriptCalls += 1;
        return { body: { items: transcriptCalls === 1 ? buildOpenTurnRows() : REFETCHED } };
      },
    });
    await startAssistantMessage(live);

    // A tap delta is in the tail when the reset arrives, to prove that it is
    // dropped and does not survive into the refetched transcript.
    pushAssistantTap(live, "stale tail");
    await settle();
    runFrame();
    await screen.findByText("stale tail");

    act(() => {
      live.fail(STREAM, {
        error: {
          code: "validation",
          message: "cursor is past the end of the log",
          details: { issues: [] },
        },
      });
    });

    await waitFor(() => {
      expect(transcriptCalls).toBeGreaterThanOrEqual(2);
    });
    await screen.findByText("Hi there, refetched.");
    expect(screen.queryByText(/stale tail/)).toBeNull();
  });

  // Markdown stays out of the streaming path. A tap delta is written into the
  // tail as plain text, with no parsing and one frame for the two deltas. The
  // prose becomes markdown only when the item's row arrives.
  it("shows a live tap as plain text in the tail, and the row as markdown when it arrives", async () => {
    const { raf, runFrame } = stubFrames();
    const { live } = await openApp(buildSession({ status: "busy" }), buildOpenTurnRows());
    await startAssistantMessage(live);
    const column = findProseColumn(await screen.findByText("Say hi"));

    pushAssistantTap(live, "**bo");
    await settle();
    pushAssistantTap(live, "ld**");
    await settle();

    expect(raf).toHaveBeenCalledTimes(1);
    runFrame();

    // The tail shows the exact characters the agent typed, unparsed.
    expect(readPageText(column)).toContain("**bold**");
    expect(column.querySelector("strong")).toBeNull();

    pushRows(live, [buildAssistantTextRow(4, "**bold**"), buildAssistantCompletionRow(5)]);

    await waitFor(() => {
      expect(within(column).getByText("bold").tagName).toBe("STRONG");
    });
    expect(readPageText(column)).not.toContain("**");
  });
});

/**
 * The assistant's prose renders as markdown. Each test opens one completed
 * turn whose whole answer is the fixture text, and checks the prose column
 * that the turn renders into.
 */
describe("Thread: the assistant's prose renders markdown", () => {
  it("renders assistant markdown", async () => {
    const answer = [
      "Here is **bold**, `inline`, a [link](https://example.com), a list:",
      "",
      "- one",
      "- two",
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
    ].join("\n");
    const column = await openAnsweredThread(answer);

    expect(within(column).getByText("bold").tagName).toBe("STRONG");
    expect(within(column).getByText("inline").tagName).toBe("CODE");

    const link = within(column).getByRole("link", { name: "link" });
    expect(link.getAttribute("href")).toBe("https://example.com");

    const items = within(within(column).getByRole("list")).getAllByRole("listitem");
    expect(items.map((item) => readPageText(item))).toEqual(["one", "two"]);

    const table = within(column).getByRole("table");
    expect(within(table).getByRole("cell", { name: "2" })).toBeDefined();

    // The fenced block has the mono font and the hairline card. These classes
    // can be on the code element, its `<pre>`, or the wrapper around it.
    const code = within(column).getByText("const x = 1;");
    const pre = code.closest("pre");
    expect(pre, "the fenced block is not a <pre>").not.toBeNull();
    const shell = [code, pre, pre?.parentElement]
      .map((element) => element?.className ?? "")
      .join(" ");
    expect(shell).toMatch(/\bfont-mono\b/);
    expect(shell).toMatch(/\bborder\b/);
    expect(shell).toContain("border-line-soft");
    expect(shell).toContain("rounded-card");

    // No markdown syntax is left in the visible text.
    const prose = readPageText(column);
    expect(prose).not.toContain("**");
    expect(prose).not.toContain("`");
    expect(prose).not.toContain("|");
  });

  it("draws no script element and no event handler from assistant text", async () => {
    const column = await openAnsweredThread(
      "before <script>alert(1)</script> and <img src=x onerror=alert(1)> after",
    );

    const prose = readPageText(column);
    expect(prose).toContain("before");
    expect(prose).toContain("after");
    expect(prose).not.toContain("<script>");
    expect(document.querySelector("script")).toBeNull();
    expect(column.querySelector("[onerror]")).toBeNull();
  });

  it("keeps soft breaks in assistant prose", async () => {
    const column = await openAnsweredThread("line one\nline two");

    // A single typed newline is a CommonMark soft break, not a line break.
    // Only the user's bubble turns on `breaks`.
    expect(column.querySelectorAll("br")).toHaveLength(0);
    const paragraph = within(column).getByText(
      (_, element) =>
        element?.tagName === "P" && readPageText(element as HTMLElement) === "line one line two",
    );
    expect(paragraph).toBeDefined();
  });
});

/**
 * The user's bubble renders as markdown too, with line breaks on. A newline
 * the user typed stays a line break, instead of collapsing into a space the
 * way a CommonMark soft break would.
 */
describe("Thread: the user's bubble renders markdown", () => {
  it("renders the user's bubble as markdown with typed line breaks", async () => {
    const typed = "Try **this** with `code`\nsecond line <b>not bold</b>\n\n- a\n- b";
    await openApp(buildSession({ status: "idle" }), buildAnsweredTurn("Sure.", typed));
    const column = findProseColumn(await screen.findByText("Sure."));

    // The bubble is still a right-aligned card: a flex row, with the card
    // styles on the element inside it.
    const rows = column.querySelectorAll('[class*="justify-end"]');
    expect(rows, "no right-aligned row for the user's bubble").toHaveLength(1);
    const flexRow = rows[0] as HTMLElement;
    expect(flexRow.className).toMatch(/\bflex\b/);
    const bubble = flexRow.firstElementChild as HTMLElement;
    expect(bubble.className).toContain("rounded-card");
    expect(bubble.className).toMatch(/\bborder\b/);
    // The full `--line` hairline, not the softer one: the bubble is a passive
    // container on the page ground, and design-language.md gives depth by that
    // hairline. The softer line left the bubble hard to see (D-84).
    expect(bubble.className).toMatch(/(^|\s)border-line(\s|$)/);
    expect(bubble.className).toContain("bg-surface");

    expect(within(bubble).getByText("this").tagName).toBe("STRONG");
    expect(within(bubble).getByText("code").tagName).toBe("CODE");

    // One line break, exactly where the user typed their newline: between the
    // inline code and the line that follows it.
    const breaks = bubble.querySelectorAll("br");
    expect(breaks).toHaveLength(1);
    const lineBreak = breaks[0]!;
    expect((lineBreak.previousSibling as HTMLElement | null)?.tagName).toBe("CODE");
    let afterTheBreak = "";
    for (let node = lineBreak.nextSibling; node !== null; node = node.nextSibling) {
      afterTheBreak += node.textContent ?? "";
    }
    expect(afterTheBreak.trim()).toContain("second line");

    // Raw HTML shows as text, not as markup.
    expect(readPageText(bubble)).toContain("<b>not bold</b>");
    expect(bubble.querySelector("b")).toBeNull();

    const list = within(bubble).getByRole("list");
    expect(list.tagName).toBe("UL");
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => readPageText(item)),
    ).toEqual(["a", "b"]);
  });
});

describe("Thread: the transcript cache only grows forwards", () => {
  it("appends the same :stream delta once, however many times it is delivered", async () => {
    // The transcript log is append-only and strictly ordered. A row at or
    // below the last position in the cache is already in the cache: either
    // replayed when the subscription resumed, or a delta delivered twice. The
    // test uses an `assistant_text` delta because `buildTurns` concatenates
    // those, so a second copy in the cache would show the sentence twice.
    const { live } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());

    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: [
          buildTranscriptRow(16, {
            _tag: "turn.started",
            eventId: "e16",
            sessionId: SESSION_ID,
            at: "2026-09-08T10:02:00.000Z",
            turnId: "t3",
          }),
        ],
        cursor: "16",
      });
    });
    await settle();

    const again = {
      _tag: "delta" as const,
      items: [
        buildTranscriptRow(17, {
          _tag: "content.delta" as const,
          eventId: "e17",
          sessionId: SESSION_ID,
          at: "2026-09-08T10:02:01.000Z",
          turnId: "t3",
          itemId: "a3",
          streamKind: "assistant_text" as const,
          delta: "One more thing.",
        }),
      ],
      cursor: "17",
    };

    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), again);
    });
    await settle();
    const answer = findAnswerArea(await screen.findByText("One more thing."));

    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), again);
    });
    // React Query notifies its observers in a macrotask, which `settle` does
    // not wait for. Without this wait, a re-render caused by the delta would
    // still be pending, and the assertion below would pass only because it
    // ran too early.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(answer.textContent).toBe("One more thing.");
    expect(readPageText()).not.toContain("One more thing.One more thing.");
  });
});

describe("Thread: live subscriptions", () => {
  it("subscribes to exactly the session's stream and tap topics and the subagent topic while mounted, and ends them on unmount", async () => {
    const { live, router } = await openApp(
      buildSession({ status: "idle" }),
      buildTwoCompletedTurns(),
    );

    // The shell has its own subscriptions whatever screen is open (for
    // example the sidebar's `session` invalidation topic). The assertion
    // therefore checks only the per-session topics, which start with
    // `session:`, and the `subagent` topic, which only a thread opens.
    const listThreadTopics = () =>
      live.topics().filter((topic) => topic.startsWith("session:") || topic === "subagent");

    await waitFor(() => {
      expect([...listThreadTopics()].sort()).toEqual(
        [buildSessionStreamTopic(SESSION_ID), buildSessionTapTopic(SESSION_ID), "subagent"].sort(),
      );
    });

    await act(async () => {
      await router.navigate({ to: "/" });
    });

    await waitFor(() => {
      expect(listThreadTopics()).toEqual([]);
    });
  });

  it("closes the transcript with one error when the controller sent a row the page cannot read, and keeps the rows drawn", async () => {
    const { live } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());
    await screen.findByText("Added a test too.");
    const stream = buildSessionStreamTopic(SESSION_ID);
    await waitFor(() => {
      expect(live.topics()).toContain(stream);
    });

    // A message with a tag this page does not know, as a newer controller
    // sends after it changed a row's shape.
    act(() => {
      live.push(stream, { _tag: "from-the-future" });
    });

    const note = await screen.findByText(
      "The rest of this thread can't be shown because this page is out of date. Reload the page to see it.",
    );
    expect(screen.getByText("Fix the login bug", { selector: "p" })).toBeTruthy();
    expect(screen.getByText("Added a test too.")).toBeTruthy();
    // One error note, after the last turn.
    expect(screen.getAllByText("Error:")).toHaveLength(1);
    const lastTurn = screen.getByText("Added a test too.");
    expect(lastTurn.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Neither the stream nor the tap is subscribed again: the stream would
    // stop at the same row, and no row will ever match what the tap delivers.
    // Both are awaited because they close at different times: the stream is
    // unsubscribed inside the delta handler, but the tap only when the render
    // that follows the unreadable state change has flushed its effects.
    await waitFor(() => {
      expect(live.topics()).not.toContain(stream);
      expect(live.topics()).not.toContain(buildSessionTapTopic(SESSION_ID));
    });
  });

  it("replays a just-spawned thread's rows when the transcript read returned none", async () => {
    // The loader reads the transcript while the runner is still starting the
    // session, so the transcript is empty, and the cache is never refetched
    // (staleTime Infinity). Subscribing with no cursor would mean "start at
    // the head and replay nothing", so every row written between the read
    // and the subscription would be lost for good.
    const { live } = await openApp(buildSession({ status: "busy" }), []);

    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });
    expect(live.readCursor(buildSessionStreamTopic(SESSION_ID))).toBe("0");

    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: buildTwoCompletedTurns(),
        cursor: "15",
      });
    });

    await screen.findByText("Fix the login bug", { selector: "p" });
    await screen.findByText("Added a test too.");
  });

  it("renders replayed rows that arrive after the later rows", async () => {
    // A just-spawned thread gets two deliveries: the subscribe effect runs
    // again while the cache is still empty, so both subscriptions replay from
    // cursor 0, and the second one's rows can arrive first. The transcript is
    // merged by `position` instead of appended after its last row; otherwise
    // every row of the earlier replay would be dropped as already seen.
    const { live } = await openApp(buildSession({ status: "busy" }), []);

    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    const rows = buildTwoCompletedTurns();
    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: rows.slice(4),
        cursor: "15",
      });
    });
    await settle();
    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: rows.slice(0, 4),
        cursor: "15",
      });
    });

    // The first turn's user message is in the delta that arrived second, and
    // the second turn's text is in the one that arrived first. Both are on
    // screen, in position order, not in arrival order.
    const shown = await screen.findByText("Fix the login bug", { selector: "p" });
    await screen.findByText("Added a test too.");
    expect(readPageText().indexOf("Fix the login bug")).toBeLessThan(
      readPageText().indexOf("Added a test too."),
    );
    expect(shown).toBeDefined();
  });

  it("does not carry the previous thread's cursor into a newly opened thread's :stream subscription", async () => {
    // The router does not remount this screen when only the route param
    // changes, so per-thread state, including the stream cursor, must be
    // reset explicitly. Otherwise it stays behind as leftover component state.
    const OTHER_ID = "01a06d02-b100-7000-8000-000000000002";
    const other = buildSession({ id: OTHER_ID, status: "idle", title: "A second thread" });
    const { live, router } = await openApp(
      buildSession({ status: "idle" }),
      buildTwoCompletedTurns(),
      {
        [`GET /api/v1/sessions/${OTHER_ID}`]: { body: other },
        [`GET /api/v1/sessions/${OTHER_ID}/transcript`]: { body: { items: [] } },
        [`GET /api/v1/sessions/${OTHER_ID}/subagents`]: { body: { items: [] } },
      },
    );

    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });
    // This thread has rows, so its cursor is its last position.
    expect(live.readCursor(buildSessionStreamTopic(SESSION_ID))).toBe("15");

    await act(async () => {
      await router.navigate({ to: "/threads/$sessionId", params: { sessionId: OTHER_ID } });
    });

    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(OTHER_ID));
    });
    // The second thread's transcript is empty, so its cursor must start at
    // the beginning of its log. Any other value means the previous thread's
    // cursor leaked.
    expect(live.readCursor(buildSessionStreamTopic(OTHER_ID))).toBe("0");
  });
});

const SUBAGENT_ID = "toolu_explore_auth";

const SUBAGENT = buildSubagent({
  id: SUBAGENT_ID,
  description: "Explore the auth module",
  toolCalls: 2,
  startedAt: "2026-09-08T10:00:01.000Z",
});

/** The subagent's own transcript: one turn whose answer is a single message. */
const buildSubagentTranscript = (): TranscriptRow[] =>
  buildTranscript(
    buildTurnStart("s1", "2026-09-08T10:00:01.000Z"),
    buildAssistantMessage(
      "s1",
      "2026-09-08T10:00:02.000Z",
      "sa1",
      "The auth module has two entry points.",
    ),
  );

/**
 * Builds the routes for a thread with `SUBAGENT`. The transcript route
 * answers with the subagent's rows when the request names the subagent, and
 * with the session's own rows otherwise, as the controller does.
 */
const buildSubagentRoutes = (
  sessionRows: readonly TranscriptRow[],
): Readonly<Record<string, Handler>> => ({
  [`GET /api/v1/sessions/${SESSION_ID}/subagents`]: { body: { items: [SUBAGENT] } },
  [`GET /api/v1/sessions/${SESSION_ID}/transcript`]: (call: Call) => ({
    body: {
      items: call.search.includes(`subagentId=${SUBAGENT_ID}`)
        ? buildSubagentTranscript()
        : sessionRows,
    },
  }),
});

describe("Thread: a subagent's page", () => {
  it("shows the subagent's transcript and subscribes to its topics in place of the session's", async () => {
    const rows = buildTwoCompletedTurns();
    const { live, router } = await openApp(
      buildSession({ status: "busy" }),
      rows,
      buildSubagentRoutes(rows),
    );
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId/subagents/$subagentId",
        params: { sessionId: SESSION_ID, subagentId: SUBAGENT_ID },
      });
    });

    await screen.findByText("The auth module has two entry points.");
    expect(screen.queryByText("Added a test too.")).toBeNull();
    await waitFor(() => {
      expect(live.topics()).toContain(buildSubagentStreamTopic(SESSION_ID, SUBAGENT_ID));
    });
    expect(live.topics()).toContain(buildSubagentTapTopic(SESSION_ID, SUBAGENT_ID));
    expect(live.topics()).not.toContain(buildSessionStreamTopic(SESSION_ID));
    expect(live.topics()).not.toContain(buildSessionTapTopic(SESSION_ID));
    // The thread's layout stays mounted, so the `subagent` topic stays open.
    expect(live.topics()).toContain("subagent");
    // A subagent takes no messages from the user, so its page has no composer.
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("closes the subagent's transcript with an error when the controller sent a row the page cannot read", async () => {
    const rows = buildTwoCompletedTurns();
    const { live, router } = await openApp(
      buildSession({ status: "busy" }),
      rows,
      buildSubagentRoutes(rows),
    );
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });
    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId/subagents/$subagentId",
        params: { sessionId: SESSION_ID, subagentId: SUBAGENT_ID },
      });
    });
    await screen.findByText("The auth module has two entry points.");
    const stream = buildSubagentStreamTopic(SESSION_ID, SUBAGENT_ID);
    await waitFor(() => {
      expect(live.topics()).toContain(stream);
    });

    act(() => {
      live.push(stream, { _tag: "from-the-future" });
    });

    await screen.findByText(/can't be shown because this page is out of date/);
    expect(screen.getByText("The auth module has two entry points.")).toBeTruthy();
    await waitFor(() => {
      expect(live.topics()).not.toContain(stream);
    });
  });

  it("shows the rows the thread wrote while its subagent's page was open after going back", async () => {
    // The thread's transcript stays cached while the subagent's page is open,
    // but nothing appends to it: the session's stream is not subscribed. Going
    // back subscribes again from the cached rows' cursor, and the controller
    // replays every row written after it, so the thread catches up.
    const rows = buildTwoCompletedTurns();
    const { live, router } = await openApp(
      buildSession({ status: "busy" }),
      rows,
      buildSubagentRoutes(rows),
    );
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId/subagents/$subagentId",
        params: { sessionId: SESSION_ID, subagentId: SUBAGENT_ID },
      });
    });
    await waitFor(() => {
      expect(live.topics()).not.toContain(buildSessionStreamTopic(SESSION_ID));
    });

    await act(async () => {
      await router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } });
    });
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });
    // The new subscription resumes after the last cached row, not at the head
    // of the log, so the rows written meanwhile are replayed.
    expect(live.readCursor(buildSessionStreamTopic(SESSION_ID))).toBe("15");

    const written = [
      ...buildTurnStart("t3", "2026-09-08T10:02:00.000Z"),
      ...buildAssistantMessage("t3", "2026-09-08T10:02:01.000Z", "a3", "Merged the fix."),
    ].map((event, index) =>
      buildTranscriptRow(16 + index, { ...event, eventId: `e${16 + index}` }),
    );
    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: written,
        cursor: String(written.at(-1)!.position),
      });
    });

    await screen.findByText("Merged the fix.");
    expect(screen.getByText("Added a test too.")).toBeDefined();
    // The subagent's rows are cached under their own key and never show here.
    expect(screen.queryByText("The auth module has two entry points.")).toBeNull();
  });

  it("says the thread has no such subagent for an unknown subagent id", async () => {
    const rows = buildTwoCompletedTurns();
    const { router } = await openApp(
      buildSession({ status: "idle" }),
      rows,
      buildSubagentRoutes(rows),
    );

    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId/subagents/$subagentId",
        params: { sessionId: SESSION_ID, subagentId: "toolu_unknown" },
      });
    });

    await screen.findByText("This thread has no subagent with this id.");
    expect(screen.getByRole("link", { name: "Go to the thread" })).toBeDefined();
  });

  it("keeps the composer's unsent message after a visit to a subagent's page", async () => {
    const user = userEvent.setup();
    const rows = buildTwoCompletedTurns();
    const { router } = await openApp(
      buildSession({ status: "idle" }),
      rows,
      buildSubagentRoutes(rows),
    );
    await user.type(await screen.findByPlaceholderText("Reply…"), "Also check the logout path");

    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId/subagents/$subagentId",
        params: { sessionId: SESSION_ID, subagentId: SUBAGENT_ID },
      });
    });
    await screen.findByText("The auth module has two entry points.");
    await act(async () => {
      await router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } });
    });

    expect(await screen.findByPlaceholderText("Reply…")).toHaveProperty(
      "value",
      "Also check the logout path",
    );
  });
});

/**
 * jsdom computes no layout, so these tests set by hand the scroll geometry
 * that `useStickToBottom` reads, on the shell's `main`: the thread has no
 * scroll region of its own and scrolls with `main`.
 */
describe("Thread: auto-scroll follows new content", () => {
  let geometry: FakeScrollGeometry;

  beforeEach(() => {
    geometry = fakeMainScrollGeometry();
  });

  afterEach(() => {
    geometry.restore();
  });

  const buildNewRow = (): TranscriptRow =>
    buildTranscriptRow(16, {
      _tag: "turn.started",
      eventId: "e16",
      sessionId: SESSION_ID,
      at: "2026-09-08T10:02:00.000Z",
      turnId: "t3",
    });

  // Guards against the thread opening at its top. A hook that stores the
  // scrolling element in a `useEffect` gets it only after the screen's mount
  // `useLayoutEffect`, so the first follow finds no element.
  it("opens on the latest turn", async () => {
    geometry.set({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 });

    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());

    await waitFor(() => {
      expect(geometry.readScrollTop()).toBe(1000 - 100);
    });
  });

  it("scrolls to the bottom on a :stream delta when the reader was at the bottom", async () => {
    const { live } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    geometry.set({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });
    geometry.scroll();
    await settle();

    // In a real browser, scrollHeight already includes the new row when the
    // layout effect after this delta's commit runs.
    geometry.set({ scrollTop: 900, scrollHeight: 1200, clientHeight: 100 });
    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: [buildNewRow()],
        cursor: "16",
      });
    });

    await waitFor(() => {
      expect(geometry.readScrollTop()).toBe(1200 - 100);
    });
  });

  it("scrolls to the bottom to show the reload note when the reader was at the bottom", async () => {
    const { live } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());
    const stream = buildSessionStreamTopic(SESSION_ID);
    await waitFor(() => {
      expect(live.topics()).toContain(stream);
    });

    geometry.set({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });
    geometry.scroll();
    await settle();

    // The note adds no row and no queued input, so only the unreadable stream
    // itself can bring the reader down to it.
    geometry.set({ scrollTop: 900, scrollHeight: 1100, clientHeight: 100 });
    act(() => {
      live.push(stream, { _tag: "from-the-future" });
    });

    await waitFor(() => {
      expect(geometry.readScrollTop()).toBe(1100 - 100);
    });
  });

  it("leaves the scroll position on a :stream delta when the reader had scrolled up", async () => {
    const { live } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    geometry.set({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 });
    geometry.scroll();
    await settle();

    geometry.set({ scrollTop: 0, scrollHeight: 1200, clientHeight: 100 });
    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: [buildNewRow()],
        cursor: "16",
      });
    });
    await settle();

    expect(geometry.readScrollTop()).toBe(0);
  });
});

/**
 * The thread's header is the screen's own first row, and the shell's top bar
 * is hidden on this route. These tests replace the two "Thread: top bar"
 * tests, which checked the old shell title and its `thread · <short id>`
 * breadcrumb.
 *
 * How these tests find the header:
 * - The breadcrumb `Threads`, the slash after it and the title are separate
 *   elements in one row, so the row is the slash's parent element.
 * - The overflow button's accessible name is the glyph `…`, as in spec 14.
 *   It has no `aria-label`; adding one means changing this test.
 */
describe("Thread: the header is the screen's first row", () => {
  it("shows Threads / then the session title, with a disabled … button", async () => {
    await openApp(
      buildSession({ status: "idle", title: "Fix the login bug" }),
      buildTwoCompletedTurns(),
    );

    const chrome = await findThreadChrome();
    expect(readPageText(chrome)).toMatch(/^Threads \/ Fix the login bug/);

    const overflow = screen.getByRole<HTMLButtonElement>("button", { name: "…" });
    expect(chrome?.contains(overflow)).toBe(true);
    expect(overflow.disabled).toBe(true);
  });

  it("shows the run that started a step session as its crumb, linked to the run", async () => {
    const runId = "0199c0ff-2222-7000-8000-00003db7d6a1";
    await openApp(
      buildSession({
        status: "idle",
        title: "Fix and ship a pull request · implement",
        runId,
        stepId: "implement",
      }),
      buildTwoCompletedTurns(),
    );

    const link = await screen.findByRole("link", { name: "run 3db7d6a1" });
    expect(link.getAttribute("href")).toBe(`/runs/${runId}`);
    expect(readPageText(await findThreadChrome())).toMatch(
      /^run 3db7d6a1 \/ Fix and ship a pull request · implement/,
    );
  });

  it("truncates a long title instead of pushing the breadcrumb or the actions out of place", async () => {
    const longTitle =
      "Fix the login bug for real this time and also the logout bug and the signup bug";
    await openApp(buildSession({ status: "idle", title: longTitle }), buildTwoCompletedTurns());

    const crumb = (await findThreadChrome()).firstElementChild;
    expect(readPageText(crumb as HTMLElement)).toBe("Threads");
    expect(screen.getByText(longTitle).className).toContain("truncate");
    // The breadcrumb and the actions still render in full; only the title is truncated.
    expect(crumb?.className).toContain("shrink-0");
  });

  it("still warns about a time zone this browser does not know, even with the top bar hidden", async () => {
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/settings": {
        body: {
          controller: {},
          user: {
            "onboarding.completedSteps": ["timezone", "assistant"],
            timezone: "Mars/Olympus",
          },
        },
      },
    });

    // The thread's header shows the title, but nothing else on the screen
    // shows this warning. Without it, the thread would show its timestamps
    // in the wrong zone with no hint of the problem.
    expect(await screen.findByText(/does not know the zone Mars\/Olympus/)).toBeDefined();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });

  it("renders no shell title above it: no h1 and no thread · breadcrumb anywhere", async () => {
    await openApp(
      buildSession({ status: "idle", title: "Fix the login bug" }),
      buildTwoCompletedTurns(),
    );

    expect(readPageText(await findThreadChrome())).toMatch(/^Threads \/ /);
    expect(readPageText()).not.toContain("thread · ");
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });
});

/**
 * Tests for the composer at the bottom of a started thread (the in-thread
 * half of the "Web: composer" table). They drive the app only through
 * `renderApp` and the stubbed `fetch` and `LiveStub`.
 *
 * Where the spec leaves a rendering detail open, these tests make the same
 * assumptions as `new.integration.test.tsx`:
 * - A lone icon button shows why it is disabled in its `title`.
 * - The accessible names of the send, Steer, Cancel and Stop controls contain
 *   the exact words from the spec ("send", "Steer", "Cancel", "Stop").
 */
describe("Thread: composer read-only fields and model switch", () => {
  it("renders workspace, machine and access mode as read-only values with no menu", async () => {
    const user = userEvent.setup();
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());

    expect(readPageText()).toContain("No workspace");
    expect(readPageText()).toContain(RUNNER_STARTED.name);
    expect(readPageText()).toContain("Approval required");

    // Clicking any of these values never shows another option; that is the
    // "no menu" part of the criterion. A read-only value could still be a
    // `<button>`, so the test checks that the other option is absent after
    // the click, not which element type the value is.
    await user.click(screen.getByText(RUNNER_STARTED.name));
    expect(screen.queryByText(RUNNER_OTHER.name)).toBeNull();

    await user.click(screen.getByText("No workspace"));
    expect(screen.queryByText("Adopt a folder on this machine…")).toBeNull();

    await user.click(screen.getByText("Approval required"));
    expect(screen.queryByText("Full access")).toBeNull();
  });

  it("offers a running thread one flat list of its account's models, and says other models start a new thread", async () => {
    const user = userEvent.setup();
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());

    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    const menu = await screen.findByRole("dialog");

    // The account and the harness are fixed once the thread has started, so
    // the menu has no lanes, no Recent, and none of the other account's models.
    expect(within(menu).getByRole("button", { name: /claude sonnet 5/i }).textContent).toContain(
      "✓",
    );
    expect(within(menu).getByRole("button", { name: /claude opus 5/i })).toBeDefined();
    expect(within(menu).queryByText(/claude haiku 5/i)).toBeNull();
    expect(within(menu).queryByText("Recent")).toBeNull();
    expect(within(menu).queryByText("Anthropic · work")).toBeNull();
    expect(readPageText(menu)).toContain("Other models start a new thread.");
  });

  it("offers a running thread no New row, because only a draft's profile announces models", async () => {
    const user = userEvent.setup();
    const main = buildMainProfile([ACCOUNT_STARTED, ACCOUNT_OTHER]);
    const announcing = {
      ...main,
      accounts: main.accounts.map((section) => ({
        ...section,
        newModels: [
          {
            model: "claude-opus-5-6",
            name: "Claude Opus 5.6",
            firstSeenAt: "2026-10-26T10:00:00.000Z",
          },
        ],
      })),
    };
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/model-profiles": { body: [announcing] },
    });

    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    const menu = await screen.findByRole("dialog");

    expect(within(menu).queryByText("Claude Opus 5.6")).toBeNull();
    expect(within(menu).queryByRole("button", { name: /^add /i })).toBeNull();
  });

  // Picking a model does not patch the session. The pick is draft state that
  // is sent with the next submission.
  it("shows the picked model in the pill without sending anything when a model of the same account is chosen", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());

    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    await user.click(screen.getByRole("button", { name: /claude opus 5/i }));

    expect(
      api.calls.some(
        (call) => call.method === "PATCH" && call.path === `/api/v1/sessions/${SESSION_ID}`,
      ),
    ).toBe(false);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /claude opus 5/i })).toBeDefined();
    });
  });
});

const INPUT_ID = "01a06d02-5000-7000-8000-000000000001";

/** Builds one queued input for a busy thread's queue list. `overrides` replaces any field. */
const buildQueuedInput = (overrides: Partial<Input> = {}): Input => ({
  id: INPUT_ID,
  sessionId: SESSION_ID,
  source: "user",
  actor: "user",
  text: "Also check the logs",
  attachments: [],
  status: "queued",
  delivery: null,
  createdAt: "2026-09-08T10:02:00.000Z",
  deliveredAt: null,
  sentAt: null,
  reason: null,
  ...overrides,
});

describe("Thread: input queue", () => {
  it("sends POST /sessions/:id/input on an idle thread and clears the textarea once the result is opened", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: INPUT_ID, result: "opened" },
      },
    });

    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const call = await waitFor(() => {
      const found = api.calls.find(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found === undefined) throw new Error("input not sent yet");
      return found;
    });
    // An input carries only the picks made since the last submission. An
    // untouched composer sends only the text, and the session keeps its
    // current model and options.
    expect(call.body).toEqual({ text: "Also check the logs" });

    await waitFor(() => {
      expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
    });
  });

  // `isPending` reaches the composer a tick after `mutate`, so two Enters in
  // one tick could both send.
  it("sends once when Enter is pressed twice before the first input is answered", async () => {
    const user = userEvent.setup();
    let release = (): void => {};
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: () =>
        new Promise((resolve) => {
          release = () => resolve({ body: { inputId: INPUT_ID, result: "opened" } });
        }),
    });

    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    await user.type(box, "Also check the logs");
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });
    await settle();

    expect(
      api.calls.filter(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      ),
    ).toHaveLength(1);
    release();
  });

  // Guards against clearing the box on success when the user typed more
  // while the input was in flight.
  it("keeps text typed while an input is in flight", async () => {
    const user = userEvent.setup();
    let release = (): void => {};
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: () =>
        new Promise((resolve) => {
          release = () => resolve({ body: { inputId: INPUT_ID, result: "opened" } });
        }),
    });

    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    await user.type(box, "Also check the logs{Enter}");
    await waitFor(() => {
      expect(
        api.calls.some(
          (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
        ),
      ).toBe(true);
    });
    await user.type(box, " and the metrics");
    release();
    await settle();

    expect(box.value).toBe("Also check the logs and the metrics");
  });

  it("shows a queued input in a list above the composer with Steer and Cancel, read from GET /sessions/:id/inputs", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: INPUT_ID, result: "queued" },
      },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: { body: { items: [buildQueuedInput()] } },
    });

    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    await screen.findByText("Also check the logs");
    expect(screen.getByRole("button", { name: /steer/i })).toBeDefined();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeDefined();
    expect(
      api.calls.some(
        (call) => call.method === "GET" && call.path === `/api/v1/sessions/${SESSION_ID}/inputs`,
      ),
    ).toBe(true);
  });

  it("calls steer and removes the row from the list once the result is steered", async () => {
    const user = userEvent.setup();
    // The stub empties the list once steer has actually been called, not
    // after a fixed number of calls. On its first connection, the live
    // connection makes every mutable query refetch once (see `runConnection`
    // in `packages/client-core/src/live/live.ts`), before the steer click. A
    // "second call returns an empty list" counter would be used up by that
    // refetch instead of the steer.
    let delivered = false;
    const { api } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: () => ({
        body: { items: delivered ? [] : [buildQueuedInput()] },
      }),
      [`POST /api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}/steer`]: () => {
        delivered = true;
        return { body: { inputId: INPUT_ID, result: "steered" } };
      },
    });

    await screen.findByText("Also check the logs");
    await user.click(screen.getByRole("button", { name: /steer/i }));

    await waitFor(() => {
      expect(
        api.calls.some(
          (call) =>
            call.method === "POST" &&
            call.path === `/api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}/steer`,
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("Also check the logs")).toBeNull();
    });
  });

  it("calls cancel (DELETE) and removes the row from the list", async () => {
    const user = userEvent.setup();
    // As in the steer test above, the stub empties the list once cancel has
    // actually been called, not after a fixed number of calls.
    let delivered = false;
    const { api } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: () => ({
        body: { items: delivered ? [] : [buildQueuedInput()] },
      }),
      [`DELETE /api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}`]: () => {
        delivered = true;
        return { body: buildQueuedInput({ status: "cancelled" }) };
      },
    });

    await screen.findByText("Also check the logs");
    await user.click(screen.getByRole("button", { name: /cancel/i }));

    await waitFor(() => {
      expect(
        api.calls.some(
          (call) =>
            call.method === "DELETE" &&
            call.path === `/api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}`,
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("Also check the logs")).toBeNull();
    });
  });

  it("shows a queued row's reason when the controller set one", async () => {
    await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: {
        body: { items: [buildQueuedInput({ reason: "the runner has not answered yet" })] },
      },
    });

    await screen.findByText("the runner has not answered yet");
  });

  it("refetches the queued list when the session is invalidated", async () => {
    let inputsCalls = 0;
    const { live } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: () => {
        inputsCalls += 1;
        return { body: { items: [buildQueuedInput()] } };
      },
    });

    await screen.findByText("Also check the logs");
    const before = inputsCalls;

    await waitFor(() => {
      expect(live.topics()).toContain("session");
    });
    act(() => {
      live.push("session", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    });

    await waitFor(() => {
      expect(inputsCalls).toBeGreaterThan(before);
    });
  });

  it("shows the message and keeps the row when a steer attempt fails with invalid_state", async () => {
    const user = userEvent.setup();
    await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: { body: { items: [buildQueuedInput()] } },
      [`POST /api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}/steer`]: {
        status: 409,
        body: buildErrorBody("invalid_state", "the turn already finished"),
      },
    });

    await screen.findByText("Also check the logs");
    await user.click(screen.getByRole("button", { name: /steer/i }));

    expect((await screen.findByRole("alert")).textContent).toBe("the turn already finished");
    expect(screen.getByText("Also check the logs")).toBeDefined();
  });
});

/**
 * Opens `fixture`, a busy session, clicks Stop, and checks that Stop stays
 * gone when the interrupt's answer arrives after the live connection has
 * already reported the session idle.
 *
 * The controller answers `session.interrupt` with the session as it read it
 * before the interrupt, still busy. The app must not write that answer into
 * the cache, or the late answer would bring Stop back on an idle session.
 * `extra` adds the routes the screen needs besides the session's own.
 */
const checkLateInterruptAnswerKeepsStopGone = async (
  fixture: Session,
  extra: Readonly<Record<string, Handler>> = {},
) => {
  const user = userEvent.setup();
  let current = fixture;
  let answerInterrupt: (answer: { body: unknown }) => void = () => {};
  const { api, live } = await openApp(fixture, buildTwoCompletedTurns(), {
    ...extra,
    [`GET /api/v1/sessions/${fixture.id}`]: () => ({ body: current }),
    [`POST /api/v1/sessions/${fixture.id}/interrupt`]: () =>
      new Promise((resolve) => {
        answerInterrupt = resolve;
      }),
  });

  await user.click(await screen.findByRole("button", { name: /^stop$/i }));
  await waitFor(() => {
    expect(
      api.calls.some(
        (call) =>
          call.method === "POST" && call.path === `/api/v1/sessions/${fixture.id}/interrupt`,
      ),
    ).toBe(true);
  });

  current = { ...fixture, status: "idle" };
  await waitFor(() => {
    expect(live.topics()).toContain("session");
  });
  act(() => {
    live.push("session", { _tag: "invalidate", ids: [fixture.id], kind: "updated" });
  });
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
  });

  await act(async () => {
    answerInterrupt({ body: fixture });
    // A real wait, not microtasks: the answer passes through `fetch`, the
    // client's decoding and React Query before it could reach the cache.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
};

describe("Thread: stop control", () => {
  it("shows Stop on a busy thread and calls POST /sessions/:id/interrupt", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`POST /api/v1/sessions/${SESSION_ID}/interrupt`]: { body: buildSession({ status: "idle" }) },
    });

    await user.click(screen.getByRole("button", { name: /^stop$/i }));

    await waitFor(() => {
      expect(
        api.calls.some(
          (call) =>
            call.method === "POST" && call.path === `/api/v1/sessions/${SESSION_ID}/interrupt`,
        ),
      ).toBe(true);
    });
  });

  it("keeps Stop gone when the interrupt answers after the session went idle", async () => {
    await checkLateInterruptAnswerKeepsStopGone(buildSession({ status: "busy" }));
  });

  it("has no Stop control on an idle thread", async () => {
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());
    expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
  });

  it("has no Stop control on an exited thread", async () => {
    await openApp(
      buildSession({ status: "exited", exitedAt: "2026-09-08T10:05:00.000Z" }),
      buildTwoCompletedTurns(),
    );

    expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
  });
});

/**
 * Tests for the model options on a started thread. The
 * picks are draft state that stays in the browser until the next submission.
 * After the server stores them, the pill shows the stored session values.
 *
 * These tests return `ACCOUNT_OPTIONS` from `GET /api/v1/providers`, the
 * only fixture whose models have an `effort` descriptor.
 */
describe("Thread: model options are sent with the submission", () => {
  const providers = { body: [ACCOUNT_OPTIONS, ACCOUNT_OTHER] };

  it("sends nothing when an option is picked, and carries the pick on the next input", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/provider-accounts": providers,
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: INPUT_ID, result: "opened" },
      },
    });

    await user.click(screen.getByRole("button", { name: "Medium" }));
    await user.click(await screen.findByRole("radio", { name: "High" }));

    // The pick itself writes nothing: neither the input route nor the update
    // route is called before the user sends.
    expect(
      api.calls.some(
        (call) => call.method !== "GET" && call.path.startsWith(`/api/v1/sessions/${SESSION_ID}`),
      ),
    ).toBe(false);

    await user.keyboard("{Escape}");
    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const call = await waitFor(() => {
      const found = api.calls.find(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found === undefined) throw new Error("input not sent yet");
      return found;
    });
    expect(call.body).toEqual({
      text: "Also check the logs",
      options: { effort: "high" },
    });
  });

  it("keeps the picked option when another model that offers it is picked, and never patches the session", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/provider-accounts": providers,
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: INPUT_ID, result: "opened" },
      },
    });

    await user.click(screen.getByRole("button", { name: "Medium" }));
    await user.click(await screen.findByRole("radio", { name: "High" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    await pickRow(user, /claude opus 5/i);

    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const call = await waitFor(() => {
      const found = api.calls.find(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found === undefined) throw new Error("input not sent yet");
      return found;
    });
    // Opus offers `effort` too, so the pick goes with the new model.
    expect(call.body).toEqual({
      text: "Also check the logs",
      model: "claude-opus-5",
      options: { effort: "high" },
    });
    expect(
      api.calls.some(
        (call) => call.method === "PATCH" && call.path === `/api/v1/sessions/${SESSION_ID}`,
      ),
    ).toBe(false);
  });

  it("brings a picked option back when the model that offers it is picked again", async () => {
    const user = userEvent.setup();
    const [snapshot] = ACCOUNT_OPTIONS.snapshots;
    // A third model that offers no options.
    const withPlainModel: ProviderAccount = {
      ...ACCOUNT_OPTIONS,
      snapshots: [
        {
          ...snapshot!,
          models: [
            ...snapshot!.models,
            {
              slug: "claude-haiku-4",
              name: "Claude Haiku 4",
              imageInput: { maxBytes: null },
              options: [],
            },
          ],
        },
      ],
    };
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/provider-accounts": { body: [withPlainModel] },
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: INPUT_ID, result: "opened" },
      },
    });

    await user.click(screen.getByRole("button", { name: "Medium" }));
    await user.click(await screen.findByRole("radio", { name: "High" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    await pickRow(user, /claude haiku 4/i);
    // Haiku 4 offers no options, so the selector is gone while it is picked.
    expect(screen.queryByRole("button", { name: "High" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /claude haiku 4/i }));
    await pickRow(user, /claude sonnet 5/i);
    expect(screen.getByRole("button", { name: "High" })).toBeDefined();

    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const call = await waitFor(() => {
      const found = api.calls.find(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found === undefined) throw new Error("input not sent yet");
      return found;
    });
    // Sonnet 5 is the session's own model again, so only the option travels.
    expect(call.body).toEqual({ text: "Also check the logs", options: { effort: "high" } });
  });

  it("keeps the stored options when the newly picked model offers them", async () => {
    const user = userEvent.setup();
    await openApp(
      buildSession({
        status: "idle",
        modelSelection: { model: "claude-sonnet-5", options: { effort: "high" } },
      }),
      buildTwoCompletedTurns(),
      { "GET /api/v1/provider-accounts": providers },
    );

    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    await pickRow(user, /claude opus 5/i);
    await user.click(await screen.findByRole("button", { name: "High" }));

    // The stored `high` is a choice Opus offers too, so it carries over
    // instead of falling back to the descriptor's default.
    const high = await screen.findByRole<HTMLButtonElement>("radio", { name: "High" });
    expect(high.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Medium" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.getByRole("button", { name: /claude opus 5/i })).toBeDefined();
  });

  it("clears the picks once the input is accepted, and shows the stored options instead", async () => {
    const user = userEvent.setup();
    // The controller stores the pick, so the session read after the input
    // returns it. Once the draft pick is cleared, the selector's label comes
    // from that stored value.
    let stored: Record<string, string> = {};
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/provider-accounts": providers,
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({
        body: buildSession({
          status: "idle",
          modelSelection: { model: "claude-sonnet-5", options: stored },
        }),
      }),
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: (call) => {
        stored = { ...stored, ...(call.body as { options: Record<string, string> }).options };
        return { body: { inputId: INPUT_ID, result: "opened" } };
      },
    });

    await user.click(screen.getByRole("button", { name: "Medium" }));
    await user.click(await screen.findByRole("radio", { name: "High" }));
    await user.keyboard("{Escape}");
    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    // The selector still shows high after the picks are cleared. It can only
    // do that by reading the session again after the input changed it.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "High" })).toBeDefined();
    });

    // The next submission shows that the picks were cleared: it carries none.
    await user.type(screen.getByRole("textbox"), "And the metrics");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const second = await waitFor(() => {
      const found = api.calls.filter(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found.length < 2) throw new Error("second input not sent yet");
      return found[1];
    });
    expect(second?.body).toEqual({ text: "And the metrics" });
  });

  it("keeps an option picked while the message is on its way, and clears only the picks it carried", async () => {
    const user = userEvent.setup();
    let stored: Record<string, string> = {};
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = false;
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/provider-accounts": providers,
      // The session read that follows the input is held back, so the user
      // can pick again while the send has not finished.
      [`GET /api/v1/sessions/${SESSION_ID}`]: async () => {
        if (holding) await held;
        return {
          body: buildSession({
            status: "idle",
            modelSelection: { model: "claude-sonnet-5", options: stored },
          }),
        };
      },
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: (call) => {
        stored = { ...stored, ...(call.body as { options: Record<string, string> }).options };
        holding = true;
        return { body: { inputId: INPUT_ID, result: "opened" } };
      },
    });

    await user.click(screen.getByRole("button", { name: "Medium" }));
    await user.click(await screen.findByRole("radio", { name: "High" }));
    await user.keyboard("{Escape}");
    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => {
      expect(
        api.calls.some(
          (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
        ),
      ).toBe(true);
    });

    await user.click(screen.getByRole("button", { name: "High" }));
    await user.click(await screen.findByRole("radio", { name: "Low" }));
    await user.keyboard("{Escape}");
    await act(async () => {
      release();
      await held;
    });

    await waitFor(() => {
      expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
    });
    // The stored session says high, so only the pick made after the send can
    // make the selector say low.
    expect(screen.getByRole("button", { name: "Low" })).toBeDefined();
  });

  it("keeps the picks until the session is read again, so the next send uses the stored session", async () => {
    const user = userEvent.setup();
    // The stub holds back the session read that follows the input. A second
    // send in that window must not use the old session data.
    let stored: { model: string; options: Record<string, string> } = {
      model: "claude-sonnet-5",
      options: {},
    };
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = false;

    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "GET /api/v1/provider-accounts": providers,
      [`GET /api/v1/sessions/${SESSION_ID}`]: async () => {
        if (holding) await held;
        return { body: buildSession({ status: "idle", modelSelection: stored }) };
      },
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: (call) => {
        const body = call.body as { model: string; options: Record<string, string> };
        stored = { model: body.model, options: { ...stored.options, ...body.options } };
        holding = true;
        return { body: { inputId: INPUT_ID, result: "opened" } };
      },
    });

    await user.click(screen.getByRole("button", { name: /claude sonnet 5/i }));
    await pickRow(user, /claude opus 5/i);
    await user.click(await screen.findByRole("button", { name: "Medium" }));
    await user.click(await screen.findByRole("radio", { name: "High" }));
    await user.keyboard("{Escape}");
    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    // While the read is pending, the submission is not finished: the send
    // button stays disabled, and the pill shows the picks, not the old
    // session in the cache.
    await waitFor(() => {
      const call = api.calls.find(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (call === undefined) throw new Error("input not sent yet");
    });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /send/i }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: /claude opus 5/i })).toBeDefined();
    expect(screen.getByRole("button", { name: "High" })).toBeDefined();

    await act(async () => {
      release();
      await held;
    });

    await waitFor(() => {
      expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
    });
    expect(screen.getByRole("button", { name: /claude opus 5/i })).toBeDefined();
    expect(screen.getByRole("button", { name: "High" })).toBeDefined();

    // The picks are cleared, and the next send uses the session the server
    // stored, not the one the cache held while the read was pending.
    holding = false;
    await user.type(screen.getByRole("textbox"), "And the metrics");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const second = await waitFor(() => {
      const found = api.calls.filter(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found.length < 2) throw new Error("second input not sent yet");
      return found[1];
    });
    expect(second?.body).toEqual({ text: "And the metrics" });
  });

  it("shows the stored option on a fresh render, in the selector's label and as the enabled checked choice", async () => {
    const user = userEvent.setup();
    await openApp(
      buildSession({
        status: "idle",
        modelSelection: { model: "claude-sonnet-5", options: { effort: "high" } },
      }),
      buildTwoCompletedTurns(),
      { "GET /api/v1/provider-accounts": providers },
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /claude sonnet 5/i })).toBeDefined();
    });
    expect(screen.getByRole("button", { name: "High" })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "High" }));

    const high = await screen.findByRole<HTMLButtonElement>("radio", { name: "High" });
    expect(high.getAttribute("aria-checked")).toBe("true");
    expect(high.disabled).toBe(false);

    // The stored value takes precedence over the descriptor's default.
    const medium = screen.getByRole<HTMLButtonElement>("radio", { name: "Medium" });
    expect(medium.getAttribute("aria-checked")).toBe("false");
    expect(medium.disabled).toBe(false);
  });
});

describe("Thread: an exited thread that can be resumed", () => {
  const EXITED_RESUMABLE = buildSession({
    status: "exited",
    resumable: true,
    nativeSessionId: "native-1",
    exitedAt: "2026-09-08T10:05:00.000Z",
  });

  it("looks like an idle thread: textarea and model pill enabled, no Stop, and no mention of exited", async () => {
    await openApp(EXITED_RESUMABLE, buildTwoCompletedTurns());

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(textarea.readOnly).toBe(false);
    expect(textarea.placeholder).toBe("Reply…");

    const pill = screen.getByRole<HTMLButtonElement>("button", { name: /claude sonnet 5/i });
    expect(pill.disabled).toBe(false);

    expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
    expect(readPageText()).not.toMatch(/exited/i);
  });

  it("sends the typed text to POST /sessions/:id/input and shows it as sending, never as queued, while the thread resumes", async () => {
    const user = userEvent.setup();
    // Before the send the thread has exited. The send resumes it: the
    // controller puts the session back on the queue, and its start carries
    // the input, which is then handed to the runner while the harness starts.
    let sent = false;
    const { api } = await openApp(EXITED_RESUMABLE, buildTwoCompletedTurns(), {
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: () => {
        sent = true;
        return { body: { inputId: INPUT_ID, result: "queued" } };
      },
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({
        body: sent ? { ...EXITED_RESUMABLE, status: "starting", exitedAt: null } : EXITED_RESUMABLE,
      }),
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: () => ({
        body: {
          items: sent ? [buildQueuedInput({ sentAt: "2026-09-08T10:02:00.010Z" })] : [],
        },
      }),
    });

    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    const call = await waitFor(() => {
      const found = api.calls.find(
        (each) => each.method === "POST" && each.path === `/api/v1/sessions/${SESSION_ID}/input`,
      );
      if (found === undefined) throw new Error("input not sent yet");
      return found;
    });
    expect(call.body).toEqual({ text: "Also check the logs" });

    expect(await screen.findByText("sending…")).toBeDefined();
    expect(screen.getByText("Also check the logs")).toBeDefined();
    // Nothing offers to steer or cancel a message the runner already has.
    expect(screen.queryByRole("button", { name: /steer/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
  });
});

describe("Thread: an exited thread that cannot be resumed", () => {
  it.each<[string, string | null]>([
    ["its transcript is gone", null],
    ["its runner was retired", "native-1"],
  ])("is read-only and explains that %s", async (reason, nativeSessionId) => {
    await openApp(
      buildSession({
        status: "exited",
        resumable: false,
        nativeSessionId,
        exitedAt: "2026-09-08T10:05:00.000Z",
      }),
      buildTwoCompletedTurns(),
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(textarea.readOnly).toBe(true);
    expect(textarea.placeholder).toBe(`This thread can't be resumed: ${reason}.`);

    const pill = screen.getByRole<HTMLButtonElement>("button", { name: /claude sonnet 5/i });
    expect(pill.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /send/i }).disabled).toBe(true);
  });
});

/**
 * Tests for the composer on an active thread: the note shown under a model
 * pick until it is sent, and the fields that locked when the thread started.
 *
 * How these tests find things:
 * - The model pill is the button whose accessible name contains the model's
 *   *display* name ("Claude Sonnet 5").
 * - A locked field is the element with the `title`, and "no button" means
 *   that element is not a button.
 */
describe("Composer: a model pick is pending until it is sent", () => {
  it("notes that the change applies on send, shows it on the pill, and removes the note once the session has it", async () => {
    const user = userEvent.setup();
    // The controller stores the model from the input, so the session read
    // after it returns the new model, and that removes the note.
    let stored = { model: "claude-sonnet-5", options: {} as Record<string, string> };
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({
        body: buildSession({ status: "idle", modelSelection: stored }),
      }),
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: (call) => {
        stored = { model: (call.body as { model: string }).model, options: {} };
        return { body: { inputId: INPUT_ID, result: "opened" } };
      },
    });

    expect(readPageText()).not.toContain("model change applies on send");

    await user.click(await screen.findByRole("button", { name: /claude sonnet 5/i }));
    await pickRow(user, /claude opus 5/i);

    // The pick is not sent yet, so the card shows a note, and the pill
    // already shows the model that will be sent.
    await waitFor(() => {
      expect(readPageText()).toContain("model change applies on send");
    });
    expect(screen.getByRole("button", { name: /claude opus 5/i })).toBeDefined();

    await user.type(screen.getByRole("textbox"), "Also check the logs");
    await user.click(screen.getByRole("button", { name: /send/i }));

    // Once the session has the new model, nothing is pending, so the note is
    // gone.
    await waitFor(() => {
      expect(readPageText()).not.toContain("model change applies on send");
    });
    expect(screen.getByRole("button", { name: /claude opus 5/i })).toBeDefined();
  });
});

describe("Composer: fields that locked when the thread started explain why", () => {
  it("renders the access mode, the workspace and the machine as plain text, with the reason as their tooltip", async () => {
    await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns());

    for (const field of ["access mode", "workspace", "machine"]) {
      const locked = await screen.findByTitle(`Create a new thread to change the ${field}`);
      expect(locked.tagName).not.toBe("BUTTON");
      expect(locked.closest("button")).toBeNull();
    }

    // None of the three is a menu trigger under another accessible name either.
    expect(screen.queryByRole("button", { name: /approval required/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /no workspace/i })).toBeNull();
    expect(screen.queryByRole("button", { name: RUNNER_STARTED.name })).toBeNull();
  });
});

/**
 * Tests for the permission card docked above the composer (spec 14 §The
 * thread surface). All the card's text comes from
 * `buildApprovalCard` in `client-core`, so these tests read the labels from
 * there instead of repeating text that `apps/web` does not own.
 */
describe("Thread: the permission card", () => {
  const REQUEST: SessionRequest = {
    requestId: "req-1",
    itemId: "tool3",
    kind: "command_approval",
    decisions: ["allow", "allow_always", "deny", "cancel"],
    detail: { command: "ls -la" },
  };

  const QUESTIONS: SessionRequest = {
    requestId: "req-2",
    itemId: "tool3",
    kind: "question",
    detail: {
      questions: [
        {
          question: "Which database should it use?",
          header: "Database",
          options: [
            { label: "SQLite", description: "the one Hercule ships" },
            { label: "Postgres", description: "somebody else's server" },
          ],
          multiSelect: false,
        },
      ],
    },
  };

  /** Builds a live turn whose only open item is the one `REQUEST` is about. */
  const buildParkedRows = (): TranscriptRow[] => [
    buildTranscriptRow(0, {
      _tag: "turn.started",
      eventId: "e0",
      sessionId: SESSION_ID,
      at: "2026-09-08T11:00:00.000Z",
      turnId: "t3",
    }),
    buildTranscriptRow(1, {
      _tag: "item.started",
      eventId: "e1",
      sessionId: SESSION_ID,
      at: "2026-09-08T11:00:00.100Z",
      turnId: "t3",
      itemId: "u3",
      kind: "user_message",
      detail: { text: "List the files" },
    }),
    buildTranscriptRow(2, {
      _tag: "item.completed",
      eventId: "e2",
      sessionId: SESSION_ID,
      at: "2026-09-08T11:00:00.100Z",
      turnId: "t3",
      itemId: "u3",
      kind: "user_message",
      status: "completed",
      detail: { text: "List the files" },
    }),
    buildTranscriptRow(3, {
      _tag: "item.started",
      eventId: "e3",
      sessionId: SESSION_ID,
      at: "2026-09-08T11:00:01.000Z",
      turnId: "t3",
      itemId: "tool3",
      kind: "command_execution",
      detail: { name: "Bash", input: { command: "ls -la" } },
    }),
  ];

  /**
   * Returns a matcher for the accessible name of the card's row for
   * `decision`, using the text that `client-core` gives that row. Throws when
   * the card has no row for `decision`.
   */
  const buildAnswerMatcher = (
    request: SessionRequest,
    decision: string,
  ): ((name: string) => boolean) => {
    const found = buildApprovalCard(request).rows.find((each) => each.id === decision);
    if (found === undefined) throw new Error(`the card offers no ${decision} row`);
    const describeLine = found.describeLine.map((part) => part.text).join("");
    return (name: string) => name.includes(found.label) && name.includes(describeLine);
  };

  /** Returns the composer's card, the raised box that holds the message. Throws if it is missing. */
  const getComposerCard = (): HTMLElement => {
    const found = screen.getByRole("textbox").closest<HTMLElement>('[class*="bg-raised"]');
    if (found === null) throw new Error("the composer's card was not found");
    return found;
  };

  it("docks the card above the composer, with one row per offered decision and no copy in the transcript", async () => {
    await openApp(buildSession({ status: "busy", openRequests: [REQUEST] }), buildParkedRows());

    const allow = await screen.findByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") });
    // One row per offered decision, and exactly one card: the transcript does
    // not repeat it.
    for (const decision of REQUEST.decisions) {
      expect(
        screen.getAllByRole("button", { name: buildAnswerMatcher(REQUEST, decision) }),
        `${decision} does not render exactly once`,
      ).toHaveLength(1);
    }
    // The card shows the command the request is about.
    expect(readPageText()).toContain("ls -la");

    // The card is in the sticky footer, above the composer.
    const foot = allow.closest<HTMLElement>('[class*="sticky"]');
    expect(foot, "the card is not in the sticky foot").not.toBeNull();
    expect(foot?.contains(getComposerCard())).toBe(true);
    expect(
      allow.compareDocumentPosition(getComposerCard()) & Node.DOCUMENT_POSITION_FOLLOWING,
      "the composer does not follow the card",
    ).toBeTruthy();

    // The dock is a mirror image of the lip, placed above the card. The card
    // keeps its 14px radius in every state and the dock tucks under it. jsdom
    // can only check the classes; whether the two look flush needs a manual
    // check. Spec 14 §Measurements owns the sizes.
    expect(getComposerCard().className).toContain("rounded-[14px]");
    const dock = allow.closest<HTMLElement>('[class*="rounded-t-[10px]"]');
    expect(dock, "the dock is not the lip mirrored").not.toBeNull();
    expect(dock?.className).toContain("bg-surface");
    expect(dock?.className).toContain("border-line-soft");
  });

  it("posts the clicked decision once, and removes the card when the session's open request is cleared", async () => {
    const user = userEvent.setup();
    let current = buildSession({ status: "busy", openRequests: [REQUEST] });
    let release: (() => void) | undefined;
    const api = stubApi({
      ...buildThreadRoutes(current, buildParkedRows()),
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: current }),
      // The response is held until the test releases it, and it still has
      // the open request. The response is a snapshot from when the request
      // was made; the card follows the live session instead.
      [`POST /api/v1/sessions/${SESSION_ID}/respond-to-approval-request`]: () =>
        new Promise<{ readonly body: unknown }>((resolve) => {
          release = () => {
            resolve({ body: buildSession({ status: "busy", openRequests: [REQUEST] }) });
          };
        }),
    });
    const { live } = await renderApp({
      path: `/threads/${SESSION_ID}`,
      api: api.fetch,
      token: "held",
    });

    await user.click(
      await screen.findByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") }),
    );

    await waitFor(() => {
      expect(
        api.calls.filter((call) => call.path.endsWith("/respond-to-approval-request")),
      ).toHaveLength(1);
    });
    expect(
      api.calls.find((call) => call.path.endsWith("/respond-to-approval-request")),
    ).toMatchObject({
      method: "POST",
      body: { requestId: REQUEST.requestId, decision: "allow" },
    });

    // The card disappears when the session's open request is cleared, not
    // when the user clicks.
    expect(
      screen.getByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") }),
    ).toBeDefined();
    current = buildSession({ status: "busy", openRequests: [] });
    await waitFor(() => {
      expect(live.topics()).toContain("session");
    });
    act(() => {
      live.push("session", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") }),
      ).toBeNull();
    });

    // Now the response arrives, with the open request the controller still
    // had when it was called. The card, which the session has cleared, does
    // not come back.
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") })).toBeNull();
  });

  it("accepts only one answer: a second click while the request is still open sends nothing", async () => {
    const user = userEvent.setup();
    const current = buildSession({ status: "busy", openRequests: [REQUEST] });
    const api = stubApi({
      ...buildThreadRoutes(current, buildParkedRows()),
      [`POST /api/v1/sessions/${SESSION_ID}/respond-to-approval-request`]: { body: current },
    });
    await renderApp({ path: `/threads/${SESSION_ID}`, api: api.fetch, token: "held" });

    const allow = await screen.findByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") });
    await user.click(allow);
    await waitFor(() => {
      expect(
        api.calls.filter((call) => call.path.endsWith("/respond-to-approval-request")),
      ).toHaveLength(1);
    });

    // The card is still shown, because only the runner clears it. But it
    // already has its answer, and a contradicting second answer would be
    // sent and recorded in the audit log.
    await user.click(screen.getByRole("button", { name: buildAnswerMatcher(REQUEST, "deny") }));
    await user.click(allow);

    expect(
      api.calls.filter((call) => call.path.endsWith("/respond-to-approval-request")),
    ).toHaveLength(1);
  });

  it("shows the item the request is about as awaiting approval, in the attention color", async () => {
    const user = userEvent.setup();
    await openApp(buildSession({ status: "busy", openRequests: [REQUEST] }), buildParkedRows());

    await user.click(await screen.findByRole("button", { name: /^Working for/ }));

    const line = screen.getByText(/awaiting approval/);
    expect(readPageText(line)).toBe("command · ls -la · awaiting approval");
    expect(line.className).toContain("text-attn");
    expect(readPageText()).not.toContain("· running");
  });

  it("renders no card when the session has no open request", async () => {
    await openApp(buildSession({ status: "busy", openRequests: [] }), buildParkedRows());

    await screen.findByRole("textbox");
    expect(screen.queryByRole("button", { name: buildAnswerMatcher(REQUEST, "allow") })).toBeNull();
    // The composer's radius never depends on what is above it.
    expect(getComposerCard().className).toContain("rounded-[14px]");
  });

  it("shows a question request's questions with no decision", async () => {
    await openApp(buildSession({ status: "busy", openRequests: [QUESTIONS] }), buildParkedRows());

    await screen.findByText("Which database should it use?");
    // A question takes answers only; the user turns it down with Stop.
    for (const label of Object.values(APPROVAL_ANSWER_LABELS)) {
      expect(screen.queryByRole("button", { name: (name) => name.startsWith(label) })).toBeNull();
    }

    // A question is not an approval. The card shows three separate blocks,
    // not one paragraph:
    // - the header chip, styled as a lane label;
    // - the question text;
    // - each option, with its description.
    expect(screen.getByText("Database").className).toContain("uppercase");
    expect(screen.getByText("Which database should it use?")).toBeDefined();
    expect(screen.getByText("the one Hercule ships")).toBeDefined();
    // The dock answers the question itself, so it no longer tells the user to
    // cancel the turn and reply.
    expect(readPageText()).not.toContain("not built yet");
  });
});

/**
 * Tests for answering a `question` request. The composer answers a question
 * the dock shows: it shows and edits the question's own answer, and its step
 * button takes the place of Send. The dock draws the question and its
 * options, and keeps its own field only where the composer cannot answer (a
 * secret question). The answers go to `session.respondToQuestion` as
 * `{ requestId, answers }`.
 */
describe("Thread: answering the agent's questions", () => {
  /** One question of a `question` request, as the contract types it. */
  type Question = Extract<SessionRequest, { kind: "question" }>["detail"]["questions"][number];

  /** A single-select question. */
  const STORAGE: Question = {
    question: "Which storage should drafts use?",
    header: "Storage",
    options: [
      { label: "localStorage", description: "small and synchronous" },
      { label: "IndexedDB", description: "large and asynchronous" },
    ],
    multiSelect: false,
  };

  /** A multiSelect question. */
  const FEATURES: Question = {
    question: "Which features should ship?",
    header: "Features",
    options: [
      { label: "Sync", description: "" },
      { label: "Search", description: "" },
    ],
    multiSelect: true,
  };

  /** A question request with a single-select question, then a multiSelect one. */
  const QUESTIONS: SessionRequest = {
    requestId: "req-2",
    itemId: "tool3",
    kind: "question",
    detail: { questions: [STORAGE, FEATURES] },
  };

  /** A question request with only the single-select question. */
  const ONE_QUESTION: SessionRequest = {
    ...QUESTIONS,
    detail: { questions: [STORAGE] },
  };

  const RESPOND_TO_QUESTION = `POST /api/v1/sessions/${SESSION_ID}/respond-to-question`;

  /**
   * Opens the thread parked on `request`, with a controller that accepts
   * every answer, and returns the app and its stubbed API.
   */
  const openParked = (request: SessionRequest) => {
    const session = buildSession({ status: "busy", openRequests: [request] });
    return openApp(session, [], {
      [RESPOND_TO_QUESTION]: { body: session },
      [`POST /api/v1/sessions/${SESSION_ID}/interrupt`]: { body: session },
    });
  };

  /**
   * Opens a busy thread with `initial` open Requests and returns the app, its
   * stubbed API, and `setOpenRequests`, which changes the session's open
   * Requests the way the controller does: the read answers with the new
   * session, and the live `session` topic nudges the app to read it. `extra`
   * adds or replaces stubbed routes.
   */
  const openLive = async (
    initial: readonly SessionRequest[],
    extra: Readonly<Record<string, Handler>> = {},
  ) => {
    let current = buildSession({ status: "busy", openRequests: initial });
    const app = await openApp(current, [], {
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: current }),
      [RESPOND_TO_QUESTION]: () => ({ body: current }),
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: "01a06d02-5000-7000-8000-000000000001", result: "queued" },
      },
      ...extra,
    });
    await waitFor(() => {
      expect(app.live.topics()).toContain("session");
    });
    const setOpenRequests = (openRequests: readonly SessionRequest[]): void => {
      current = buildSession({ status: "busy", openRequests });
      act(() => {
        app.live.push("session", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
      });
    };
    return { ...app, setOpenRequests };
  };

  /**
   * Opens the thread parked on `request`, with a controller that refuses the
   * first answer with a 409 and accepts every later one, and returns the app
   * and its stubbed API.
   */
  const openRefusingFirstAnswer = (request: SessionRequest) => {
    const session = buildSession({ status: "busy", openRequests: [request] });
    const replies = [
      {
        status: 409,
        body: buildErrorBody("invalid_state", "The harness did not take the answer."),
      },
      { body: session },
    ];
    return openApp(session, [], { [RESPOND_TO_QUESTION]: () => replies.shift()! });
  };

  /**
   * Returns the bodies the app sent with `session.respondToQuestion` and
   * `session.respondToApprovalRequest`, oldest first, so a decision sent by
   * mistake would show up too.
   */
  const readBodies = (calls: readonly Call[]): readonly unknown[] =>
    calls
      .filter(
        (call) =>
          call.path.endsWith("/respond-to-question") ||
          call.path.endsWith("/respond-to-approval-request"),
      )
      .map((call) => call.body);

  /**
   * Returns the choice for the option `label`: a radio on a single-select
   * question, a checkbox on a multiSelect one. Its accessible name starts with
   * the label and may go on with the option's description.
   */
  const findChoice = (role: "radio" | "checkbox", label: string): HTMLElement =>
    screen.getByRole(role, { name: (name) => name.startsWith(label) });

  /** Returns the composer's text field, which holds the message or, while a question is answered, the answer. */
  const readComposerField = (): HTMLTextAreaElement =>
    screen.getByRole<HTMLTextAreaElement>("textbox");

  /** Returns the button that steps to the next question, or sends the answers on the last one. */
  const readStep = (label: "Next" | "Send answers"): HTMLElement =>
    screen.getByRole("button", { name: label });

  /** Checks whether `element` takes no input, through `disabled` or `aria-disabled`. */
  const isLocked = (element: HTMLElement): boolean =>
    (element as HTMLInputElement | HTMLButtonElement).disabled === true ||
    element.getAttribute("aria-disabled") === "true";

  /** Returns the question form in the dock that shows `question`'s text. */
  const findQuestionForm = async (question: string): Promise<HTMLElement> =>
    (await screen.findByText(question)).closest<HTMLElement>('[role="group"]')!;

  describe("in the composer", () => {
    it("takes the composer over: the dock shows the question and its options, and the composer holds the answer, with Next in the place of Send", async () => {
      const user = userEvent.setup();
      await openParked(QUESTIONS);

      const form = await findQuestionForm("Which storage should drafts use?");
      expect(screen.queryByText("Which features should ship?")).toBeNull();
      expect(screen.getByText("Question 1 of 2")).toBeDefined();
      expect(findChoice("radio", "localStorage")).toBeDefined();
      expect(findChoice("radio", "IndexedDB")).toBeDefined();
      expect(screen.queryAllByRole("checkbox")).toEqual([]);
      // The dock has no field and no step button of its own.
      expect(within(form).queryAllByRole("textbox")).toEqual([]);
      expect(within(form).queryAllByRole("button")).toEqual([]);
      // The composer holds the answer, with the placeholder of a question that has options.
      expect(readComposerField().placeholder).toBe("Or type your own answer");
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
      // The `+` menu keeps the MCP servers row, and turns Attach off with its reason.
      await user.click(screen.getByRole("button", { name: "Add to thread" }));
      const plusMenu = await screen.findByRole("dialog", { name: "Add to thread" });
      expect(within(plusMenu).getByText("An answer takes text only")).toBeDefined();
      expect(within(plusMenu).queryByRole("button", { name: "Attach an image" })).toBeNull();
      expect(within(plusMenu).getByRole("button", { name: /MCP servers/ })).toBeDefined();
      await user.keyboard("{Escape}");

      await user.click(findChoice("radio", "localStorage"));
      await user.click(readStep("Next"));

      expect(screen.queryByText("Which storage should drafts use?")).toBeNull();
      expect(screen.getByText("Which features should ship?")).toBeDefined();
      expect(screen.getByText("Question 2 of 2")).toBeDefined();
      expect(findChoice("checkbox", "Sync")).toBeDefined();
      expect(findChoice("checkbox", "Search")).toBeDefined();
      expect(readStep("Send answers")).toBeDefined();
      expect(screen.getByRole("button", { name: "Previous" })).toBeDefined();
    });

    it("leaves the Stop beside the step button while the session is busy, and Stop sends no answer", async () => {
      const user = userEvent.setup();
      const { api } = await openParked(QUESTIONS);

      await screen.findByText("Which storage should drafts use?");
      await user.click(screen.getByRole("button", { name: /^stop$/i }));

      await waitFor(() => {
        expect(
          api.calls.filter((call) => call.path === `/api/v1/sessions/${SESSION_ID}/interrupt`),
        ).toHaveLength(1);
      });
      expect(readBodies(api.calls)).toEqual([]);
    });

    it("shows no Stop while the session is idle, as with a message", async () => {
      const session = buildSession({
        status: "idle",
        openRequests: [{ ...ONE_QUESTION, async: true }],
      });
      const user = userEvent.setup();
      await openApp(session, []);

      await user.click(await screen.findByRole("button", { name: "Answer" }));

      await screen.findByText("Which storage should drafts use?");
      expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
      expect(readStep("Send answers")).toBeDefined();
    });

    it("sends the answers of every question, and a multi-line own answer keeps its line breaks", async () => {
      const user = userEvent.setup();
      const { api } = await openParked(QUESTIONS);

      // Each step stays off until its question is answered.
      const pick = await screen.findByRole("radio", {
        name: (name) => name.startsWith("localStorage"),
      });
      expect(isLocked(readStep("Next"))).toBe(true);
      await user.click(pick);
      expect(isLocked(readStep("Next"))).toBe(false);
      await user.click(readStep("Next"));
      expect(isLocked(readStep("Send answers"))).toBe(true);
      await user.click(findChoice("checkbox", "Sync"));
      expect(isLocked(readStep("Send answers"))).toBe(false);
      await user.click(findChoice("checkbox", "Search"));
      await user.type(readComposerField(), " Offline mode{Shift>}{Enter}{/Shift}Dark mode ");
      await user.click(readStep("Send answers"));

      await waitFor(() => {
        expect(readBodies(api.calls)).toEqual([
          {
            requestId: "req-2",
            answers: {
              Storage: "localStorage",
              Features: ["Sync", "Search", "Offline mode\nDark mode"],
            },
          },
        ]);
      });
    });

    it("answers a question with no options with the user's own text", async () => {
      const user = userEvent.setup();
      const { api } = await openParked({
        ...QUESTIONS,
        detail: { questions: [{ ...STORAGE, options: [] }] },
      });

      const form = await findQuestionForm("Which storage should drafts use?");
      expect(within(form).queryAllByRole("radio")).toEqual([]);
      // A lone question has no place ("1 of 1"), no Next and no Previous.
      expect(screen.queryByText(/\b1 of 1\b/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
      await user.type(readComposerField(), "a sqlite file");
      await user.click(readStep("Send answers"));

      await waitFor(() => {
        expect(readBodies(api.calls)).toEqual([
          { requestId: "req-2", answers: { Storage: "a sqlite file" } },
        ]);
      });
    });

    it("shows a notice and keeps the step button off while the answer is over 4,096 characters", async () => {
      await openParked({
        ...QUESTIONS,
        detail: { questions: [{ ...STORAGE, options: [] }] },
      });

      await findQuestionForm("Which storage should drafts use?");
      fireEvent.change(readComposerField(), { target: { value: "x".repeat(4097) } });
      expect((await screen.findByRole("status")).textContent).toBe(
        "This answer is longer than 4,096 characters.",
      );
      expect(isLocked(readStep("Send answers"))).toBe(true);

      fireEvent.change(readComposerField(), { target: { value: "x".repeat(4096) } });
      await waitFor(() => {
        expect(screen.queryByRole("status")).toBeNull();
      });
      expect(isLocked(readStep("Send answers"))).toBe(false);
    });

    it("locks the choices, the composer and the step button once the answers are sent", async () => {
      const user = userEvent.setup();
      const { api } = await openParked(ONE_QUESTION);

      await user.click(
        await screen.findByRole("radio", { name: (name) => name.startsWith("IndexedDB") }),
      );
      await user.click(readStep("Send answers"));
      await waitFor(() => {
        expect(readBodies(api.calls)).toHaveLength(1);
      });

      await waitFor(() => {
        expect(isLocked(readStep("Send answers"))).toBe(true);
      });
      expect(isLocked(findChoice("radio", "localStorage"))).toBe(true);
      expect(isLocked(findChoice("radio", "IndexedDB"))).toBe(true);
      expect(isLocked(readComposerField())).toBe(true);
    });

    it("sends once when Enter is pressed twice before the controller answers", async () => {
      const user = userEvent.setup();
      const session = buildSession({ status: "busy", openRequests: [ONE_QUESTION] });
      let release: (() => void) | undefined;
      const { api } = await openApp(session, [], {
        [RESPOND_TO_QUESTION]: () =>
          new Promise<{ readonly body: unknown }>((resolve) => {
            release = () => {
              resolve({ body: session });
            };
          }),
      });

      await user.type(await screen.findByRole("textbox"), "a sqlite file");
      // Both presses arrive before the app has drawn the first one's effect.
      act(() => {
        fireEvent.keyDown(readComposerField(), { key: "Enter", keyCode: 13 });
        fireEvent.keyDown(readComposerField(), { key: "Enter", keyCode: 13 });
      });
      await waitFor(() => {
        expect(readBodies(api.calls)).toHaveLength(1);
      });
      await act(async () => {
        release?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(readBodies(api.calls)).toHaveLength(1);
    });

    it("shows the controller's error as it is and keeps every answer when sending fails", async () => {
      const user = userEvent.setup();
      const { api } = await openRefusingFirstAnswer(QUESTIONS);

      await user.click(
        await screen.findByRole("radio", { name: (name) => name.startsWith("IndexedDB") }),
      );
      await user.click(readStep("Next"));
      await user.click(findChoice("checkbox", "Sync"));
      await user.type(readComposerField(), "Offline mode");
      // Enter sends from the field, which must keep the focus while the
      // answers are on their way and after a failure.
      await user.type(readComposerField(), "{Enter}");

      expect((await screen.findByRole("alert")).textContent).toBe(
        "The harness did not take the answer.",
      );
      expect(document.activeElement).toBe(readComposerField());
      expect(isLocked(readStep("Send answers"))).toBe(false);
      expect(isLocked(readComposerField())).toBe(false);
      expect((findChoice("checkbox", "Sync") as HTMLInputElement).checked).toBe(true);
      expect(readComposerField().value).toBe("Offline mode");

      // The first question's pick is kept too: sending again sends all of it.
      await user.click(readStep("Send answers"));
      await waitFor(() => {
        expect(readBodies(api.calls)).toHaveLength(2);
      });
      expect(readBodies(api.calls)[1]).toEqual({
        requestId: "req-2",
        answers: { Storage: "IndexedDB", Features: ["Sync", "Offline mode"] },
      });
    });
  });

  describe("keys and steps", () => {
    it("keeps every question's answer when the user steps back and forward", async () => {
      const user = userEvent.setup();
      const { api } = await openParked(QUESTIONS);

      await screen.findByText("Which storage should drafts use?");
      // Enter on an unanswered question steps nowhere and adds no new line.
      await user.type(readComposerField(), "{Enter}");
      expect(screen.getByText("Question 1 of 2")).toBeDefined();
      expect(readComposerField().value).toBe("");
      expect(readBodies(api.calls)).toEqual([]);

      await user.type(readComposerField(), "a sqlite file{Enter}");
      // Enter on a filled answer steps on, so Previous goes back to the first question.
      await user.click(screen.getByRole("button", { name: "Previous" }));
      expect(screen.getByText("Question 1 of 2")).toBeDefined();
      await user.click(readStep("Next"));

      await user.click(findChoice("checkbox", "Sync"));
      await user.type(readComposerField(), "Offline mode");

      await user.click(screen.getByRole("button", { name: "Previous" }));
      expect(screen.getByText("Question 1 of 2")).toBeDefined();
      expect(readComposerField().value).toBe("a sqlite file");

      await user.click(readStep("Next"));
      expect(screen.getByText("Question 2 of 2")).toBeDefined();
      expect((findChoice("checkbox", "Sync") as HTMLInputElement).checked).toBe(true);
      expect(readComposerField().value).toBe("Offline mode");
      await user.click(readStep("Send answers"));

      await waitFor(() => {
        expect(readBodies(api.calls)).toEqual([
          {
            requestId: "req-2",
            answers: { Storage: "a sqlite file", Features: ["Sync", "Offline mode"] },
          },
        ]);
      });
    });
  });

  describe("beside the message", () => {
    it("leaves a half-typed message as it was once the answers are sent and the question closes", async () => {
      const user = userEvent.setup();
      const { api, setOpenRequests } = await openLive([]);

      await user.type(await screen.findByRole("textbox"), "Also check the logs");
      // Leaving the field ends the typing guard, so the question takes over at once.
      act(() => {
        readComposerField().blur();
      });
      setOpenRequests([ONE_QUESTION]);
      await screen.findByText("Which storage should drafts use?");
      expect(readComposerField().value).toBe("");

      await user.type(readComposerField(), "a sqlite file{Enter}");
      await waitFor(() => {
        expect(readBodies(api.calls)).toHaveLength(1);
      });
      setOpenRequests([]);

      await waitFor(() => {
        expect(screen.queryByText("Which storage should drafts use?")).toBeNull();
      });
      expect(readComposerField().value).toBe("Also check the logs");
      expect(api.calls.filter((call) => call.path.endsWith("/input"))).toEqual([]);
    });

    it("moves the text typed for a single-select question to the end of the message when the user picks an option", async () => {
      const user = userEvent.setup();
      const { api, setOpenRequests } = await openLive([]);

      await user.type(await screen.findByRole("textbox"), "Also check the logs");
      act(() => {
        readComposerField().blur();
      });
      setOpenRequests([ONE_QUESTION]);
      await screen.findByText("Which storage should drafts use?");
      await user.type(readComposerField(), "maybe a file");
      await user.click(findChoice("radio", "IndexedDB"));

      // The pick replaced the typed text, which is not erased.
      expect(readComposerField().value).toBe("");
      await user.click(readStep("Send answers"));
      await waitFor(() => {
        expect(readBodies(api.calls)).toEqual([
          { requestId: "req-2", answers: { Storage: "IndexedDB" } },
        ]);
      });
      setOpenRequests([]);
      await waitFor(() => {
        expect(screen.queryByText("Which storage should drafts use?")).toBeNull();
      });
      expect(readComposerField().value).toBe("Also check the logs\n\nmaybe a file");
    });

    it("keeps the typed text beside the picks on a multiSelect question", async () => {
      const user = userEvent.setup();
      await openParked({ ...ONE_QUESTION, detail: { questions: [FEATURES] } });

      await screen.findByText("Which features should ship?");
      await user.type(readComposerField(), "Offline mode");
      await user.click(findChoice("checkbox", "Sync"));

      expect(readComposerField().value).toBe("Offline mode");
    });

    it("refuses a pasted image with a notice, and the image does not land on the message's shelf", async () => {
      const user = userEvent.setup();
      const { setOpenRequests } = await openLive([ONE_QUESTION]);

      await screen.findByText("Which storage should drafts use?");
      fireEvent.paste(readComposerField(), {
        clipboardData: { files: [new File(["png"], "shot.png", { type: "image/png" })] },
      });

      expect((await screen.findByRole("status")).textContent).toBe(
        "An answer takes text only. Images can be sent in a message.",
      );
      expect(screen.queryByRole("list", { name: "Attached images" })).toBeNull();
      // Typing goes on, and the notice goes with the next edit.
      await user.type(readComposerField(), "a sqlite file");
      expect(screen.queryByRole("status")).toBeNull();
      setOpenRequests([]);
      await waitFor(() => {
        expect(screen.queryByText("Which storage should drafts use?")).toBeNull();
      });
      expect(screen.queryByRole("list", { name: "Attached images" })).toBeNull();
    });
  });

  describe("the typing guard", () => {
    it("waits while the user types a message, and takes over when the field loses focus", async () => {
      const user = userEvent.setup();
      const { setOpenRequests } = await openLive([]);

      await user.type(await screen.findByRole("textbox"), "Also check");
      setOpenRequests([ONE_QUESTION]);
      await screen.findByText("Which storage should drafts use?");

      // The question is docked with its options, but the composer is still the user's.
      expect(readComposerField().value).toBe("Also check");
      expect(screen.queryByRole("button", { name: "Send answers" })).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toBeDefined();
      expect(screen.queryByLabelText("Your own answer")).toBeNull();

      act(() => {
        readComposerField().blur();
      });
      await waitFor(() => {
        expect(readComposerField().placeholder).toBe("Or type your own answer");
      });
      expect(readComposerField().value).toBe("");
    });

    // The mouse press on Send must not take the focus from the field. If it did,
    // the typing guard would end, the question would take the composer over and
    // replace Send with Next before the click arrived, and the message would
    // never be sent.
    it("sends the message when the user clicks Send while the guard still holds", async () => {
      const user = userEvent.setup();
      const { api, setOpenRequests } = await openLive([]);

      await user.type(await screen.findByRole("textbox"), "Also check the logs");
      setOpenRequests([ONE_QUESTION]);
      await screen.findByText("Which storage should drafts use?");
      expect(readComposerField().value).toBe("Also check the logs");

      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(
          api.calls.filter((call) => call.path.endsWith("/input")).map((call) => call.body),
        ).toEqual([{ text: "Also check the logs" }]);
      });
      await waitFor(() => {
        expect(readComposerField().placeholder).toBe("Or type your own answer");
      });
    });
  });

  describe("an IME composition", () => {
    it("keeps the answer in the field while a composition starts and ends in it", async () => {
      const user = userEvent.setup();
      await openLive([ONE_QUESTION]);
      await waitFor(() => {
        expect(readComposerField().placeholder).toBe("Or type your own answer");
      });

      await user.type(readComposerField(), "IndexedDB");
      // A composition in the answer must not hold off the question, or the
      // field would show the saved message instead of the answer.
      fireEvent.compositionStart(readComposerField());
      expect(readComposerField().value).toBe("IndexedDB");
      expect(readComposerField().placeholder).toBe("Or type your own answer");
      fireEvent.compositionEnd(readComposerField());
      expect(readComposerField().value).toBe("IndexedDB");
      expect(readComposerField().placeholder).toBe("Or type your own answer");
    });

    it("keeps a question off the message for as long as a composition is open in it", async () => {
      const user = userEvent.setup();
      const { setOpenRequests } = await openLive([]);

      await user.type(await screen.findByRole("textbox"), "Also check");
      fireEvent.compositionStart(readComposerField());
      setOpenRequests([ONE_QUESTION]);
      await screen.findByText("Which storage should drafts use?");
      // Longer than the pause that ends the hold after typing.
      await new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS + 300));

      expect(readComposerField().value).toBe("Also check");
      expect(screen.getByRole("button", { name: "Send" })).toBeDefined();

      fireEvent.compositionEnd(readComposerField());
      await waitFor(
        () => {
          expect(readComposerField().placeholder).toBe("Or type your own answer");
        },
        { timeout: 3000 },
      );
    });
  });

  describe("the files of an answer", () => {
    it("refuses a file the picker returns after a question took the composer over", async () => {
      const { setOpenRequests } = await openLive([]);

      await screen.findByRole("textbox");
      // The picker was opened on the message and returns after the question arrived.
      setOpenRequests([ONE_QUESTION]);
      await waitFor(() => {
        expect(readComposerField().placeholder).toBe("Or type your own answer");
      });
      const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      fireEvent.change(picker, {
        target: { files: [new File(["png"], "shot.png", { type: "image/png" })] },
      });

      expect((await screen.findByRole("status")).textContent).toBe(
        "An answer takes text only. Images can be sent in a message.",
      );
      setOpenRequests([]);
      await waitFor(() => {
        expect(screen.queryByText("Which storage should drafts use?")).toBeNull();
      });
      expect(screen.queryByRole("list", { name: "Attached images" })).toBeNull();
    });
  });

  describe("errors", () => {
    it("shows a failed message send in message mode only, not beside an answer", async () => {
      const user = userEvent.setup();
      const { setOpenRequests } = await openLive([], {
        [`POST /api/v1/sessions/${SESSION_ID}/input`]: () => ({
          status: 409,
          body: buildErrorBody("invalid_state", "The message was refused."),
        }),
      });

      await user.type(await screen.findByRole("textbox"), "Also check the logs{Enter}");
      expect((await screen.findByRole("alert")).textContent).toBe("The message was refused.");

      setOpenRequests([ONE_QUESTION]);
      await waitFor(() => {
        expect(readComposerField().placeholder).toBe("Or type your own answer");
      });
      expect(screen.queryByRole("alert")).toBeNull();

      setOpenRequests([]);
      expect((await screen.findByRole("alert")).textContent).toBe("The message was refused.");
    });

    it("keeps Next focusable while the question is unanswered", async () => {
      await openParked(QUESTIONS);

      await screen.findByText("Which storage should drafts use?");
      const next = readStep("Next");
      expect(next).toHaveProperty("disabled", false);
      expect(next.getAttribute("aria-disabled")).toBe("true");
    });
  });

  describe("a secret question", () => {
    const SECRET: SessionRequest = {
      ...ONE_QUESTION,
      detail: { questions: [{ ...STORAGE, header: "Token", secret: true, options: [] }] },
    };

    it("is answered in a masked field, with a warning, apart from the message composer", async () => {
      const user = userEvent.setup();
      const { api } = await openParked(SECRET);

      await screen.findByText("Which storage should drafts use?");
      const field = screen.getByLabelText("Your own answer");
      expect(field).toHaveProperty("type", "password");
      // A password manager must not take it for a login: it is not a saved
      // password, and it is not in a form that submits.
      expect(field.getAttribute("autocomplete")).toBe("new-password");
      expect(field.closest("form")).toBeNull();
      expect(
        screen.getByText(
          "The agent asked to keep this answer secret. It is stored in the thread like any other answer.",
        ),
      ).toBeDefined();
      // The composer is still for the message: it keeps Send, and takes no answer.
      expect(readComposerField().placeholder).toBe("Queued until the turn finishes…");
      expect(screen.getByRole("button", { name: "Send" })).toBeDefined();
      await user.type(readComposerField(), "a message");

      await user.type(field, "s3cret{Enter}");

      await waitFor(() => {
        expect(readBodies(api.calls)).toEqual([
          { requestId: "req-2", answers: { Token: "s3cret" } },
        ]);
      });
      expect(readComposerField().value).toBe("a message");
    });

    it("shows a failed send in the dock, which has the field, and keeps the typed secret", async () => {
      const user = userEvent.setup();
      const { api } = await openRefusingFirstAnswer(SECRET);

      await user.type(await screen.findByLabelText("Your own answer"), "s3cret");
      await user.click(readStep("Send answers"));

      expect((await screen.findByRole("alert")).textContent).toBe(
        "The harness did not take the answer.",
      );
      expect(screen.getByLabelText("Your own answer")).toHaveProperty("value", "s3cret");
      await user.click(readStep("Send answers"));
      await waitFor(() => {
        expect(readBodies(api.calls)).toHaveLength(2);
      });
    });

    it("lets the composer answer the other questions of the same Request", async () => {
      const user = userEvent.setup();
      await openParked({
        ...QUESTIONS,
        detail: { questions: [STORAGE, { ...FEATURES, header: "Token", secret: true }] },
      });

      await screen.findByText("Which storage should drafts use?");
      expect(readComposerField().placeholder).toBe("Or type your own answer");
      await user.type(readComposerField(), "a sqlite file{Enter}");

      await screen.findByText("Which features should ship?");
      expect(screen.getByLabelText("Your own answer")).toHaveProperty("type", "password");
      expect(readComposerField().placeholder).toBe("Queued until the turn finishes…");
      // The dock steps back through the same draft.
      await user.click(screen.getByRole("button", { name: "Previous" }));
      expect(readComposerField().placeholder).toBe("Or type your own answer");
      expect(readComposerField().value).toBe("a sqlite file");
    });
  });

  describe("an async question", () => {
    const ASYNC: SessionRequest = { ...QUESTIONS, async: true };

    it("docks folded as one row, which Answer opens, and Later folds back with the answers kept", async () => {
      const user = userEvent.setup();
      await openParked(ASYNC);

      await screen.findByText("The agent asked 2 questions. It keeps working.");
      expect(screen.queryByText("Which storage should drafts use?")).toBeNull();
      // Folded, the composer is the user's.
      expect(readComposerField().placeholder).toBe("Queued until the turn finishes…");
      await user.type(readComposerField(), "a message");

      await user.click(screen.getByRole("button", { name: "Answer" }));
      await screen.findByText("Which storage should drafts use?");
      act(() => {
        readComposerField().blur();
      });
      await waitFor(() => {
        expect(readComposerField().placeholder).toBe("Or type your own answer");
      });
      await user.type(readComposerField(), "a sqlite file");

      // Later is in the title row, so it adds no row to the card.
      expect(screen.getByRole("button", { name: "Later" }).parentElement).toBe(
        screen.getByText("The agent needs answers.").parentElement,
      );
      await user.click(screen.getByRole("button", { name: "Later" }));
      await screen.findByText("The agent asked 2 questions. It keeps working.");
      expect(readComposerField().value).toBe("a message");

      await user.click(screen.getByRole("button", { name: "Answer" }));
      await screen.findByText("Which storage should drafts use?");
      act(() => {
        readComposerField().blur();
      });
      await waitFor(() => {
        expect(readComposerField().value).toBe("a sqlite file");
      });
    });
  });
});

/* ------------------------------------------------------------------ *
 * Tests for the thread's header:
 * - The header shows the project the thread belongs to.
 * - The workspace's other threads are tabs next to the title.
 * - A thread in a workspace offers a link to start a new thread there.
 *
 * The spec defines the text but not how to find these elements. These
 * tests assume:
 * - The header is still the breadcrumb's parent element, as above.
 * - A sibling tab is a link to that thread, so the tab strip is found
 *   through the links in the header.
 * - "+ New thread here" is a link with that text.
 * ------------------------------------------------------------------ */

const AT = "2026-09-10T09:00:00.000Z";

const WEBSHOP: Project = {
  id: "01a06d02-7000-7000-8000-000000000001",
  name: "webshop",
  mcpServerIds: [],
  createdAt: AT,
  updatedAt: AT,
};

const R_WEBSHOP: Resource = {
  id: "01a06d02-7100-7000-8000-000000000001",
  kind: "repo",
  remote: "git@github.com:acme/webshop.git",
  canonicalRemote: "github.com/acme/webshop",
  label: null,
  connectionId: null,
  setupCommand: null,
  workspaceInclude: true,
  projectIds: [WEBSHOP.id],
  createdAt: AT,
  updatedAt: AT,
};

const SIBLING_ID = "01a06d02-b100-7000-8000-000000000002";

const buildEphemeralWorkspace = (sessionIds: readonly string[]): Workspace => ({
  id: "01a06d02-7200-7000-8000-000000000002",
  runnerId: RUNNER_STARTED.id,
  kind: "ephemeral",
  status: "ready",
  ownership: "managed",
  retentionPolicy: "manual",
  path: null,
  observedAt: null,
  warnings: [],
  checkouts: [
    {
      checkoutId: "01a06d02-7300-7000-8000-000000000002",
      resourceId: R_WEBSHOP.id,
      form: "worktree",
      subdirectory: null,
      branch: "hercule/thread-3f1",
      branches: ["hercule/thread-3f1"],
      defaultBranch: "main",
      remoteBranches: [],
      headCommit: null,
      baseCommit: null,
      startingRevision: null,
      baseBranch: null,
      changeTotals: null,
    },
  ],
  designatedConnectionId: null,
  message: null,
  sessionIds,
  keptUntil: null,
  diskUsage: null,
  diskUsageError: null,
  createdAt: AT,
  provisionedAt: AT,
  lastUsedAt: AT,
  disposedAt: null,
});

const buildPrimaryWorkspace = (sessionIds: readonly string[]): Workspace => ({
  ...buildEphemeralWorkspace(sessionIds),
  id: "01a06d02-7200-7000-8000-000000000001",
  kind: "primary",
  checkouts: [
    {
      checkoutId: "01a06d02-7300-7000-8000-000000000001",
      resourceId: R_WEBSHOP.id,
      form: "clone",
      subdirectory: null,
      branch: "main",
      branches: ["main"],
      defaultBranch: "main",
      remoteBranches: [],
      headCommit: null,
      baseCommit: null,
      startingRevision: null,
      baseBranch: null,
      changeTotals: null,
    },
  ],
});

const SIBLING: Session = buildSession({
  id: SIBLING_ID,
  title: "Write the retry runbook",
  status: "busy",
  projectId: WEBSHOP.id,
});

/** Builds the routes for one thread's project, workspaces and sessions. */
const buildThreadWorldRoutes = (
  workspaces: readonly Workspace[],
  sessions: readonly Session[],
): Readonly<Record<string, Handler>> => ({
  "GET /api/v1/projects": { body: { items: [WEBSHOP] } },
  [`GET /api/v1/projects/${WEBSHOP.id}`]: { body: WEBSHOP },
  "GET /api/v1/resources": { body: { items: [R_WEBSHOP] } },
  "GET /api/v1/workspaces": { body: { items: workspaces } },
  "GET /api/v1/sessions": { body: { items: sessions } },
  [`GET /api/v1/sessions/${SIBLING_ID}`]: { body: SIBLING },
  [`GET /api/v1/sessions/${SIBLING_ID}/transcript`]: { body: { items: [] } },
  [`GET /api/v1/sessions/${SIBLING_ID}/subagents`]: { body: { items: [] } },
});

const findThreadChrome = async (): Promise<HTMLElement> => {
  const crumb = await waitFor(() => screen.getByText(/\/$/));
  const row = crumb.parentElement;
  if (row === null) throw new Error("the breadcrumb has no parent row");
  return row;
};

describe("Thread: the header shows the project and the workspace's threads", () => {
  const buildSessionInWorkspace = (workspaceId: string): Session =>
    buildSession({ status: "idle", projectId: WEBSHOP.id, workspaceId });

  it("shows the thread's project in the breadcrumb", async () => {
    const fixture = buildSessionInWorkspace(buildEphemeralWorkspace([SESSION_ID]).id);
    await openApp(
      fixture,
      buildTwoCompletedTurns(),
      buildThreadWorldRoutes([buildEphemeralWorkspace([SESSION_ID])], [fixture]),
    );

    expect(readPageText(await findThreadChrome())).toMatch(/^webshop \/ Fix the login bug/);
  });

  it("keeps Threads / on a thread that belongs to no project", async () => {
    const fixture = buildSession({ status: "idle", projectId: null, workspaceId: null });
    await openApp(fixture, buildTwoCompletedTurns(), buildThreadWorldRoutes([], [fixture]));

    expect(readPageText(await findThreadChrome())).toMatch(/^Threads \/ Fix the login bug/);
  });

  it("shows no tabs next to the title while the workspace has one thread", async () => {
    const workspace = buildEphemeralWorkspace([SESSION_ID]);
    const fixture = buildSessionInWorkspace(workspace.id);
    await openApp(
      fixture,
      buildTwoCompletedTurns(),
      buildThreadWorldRoutes([workspace], [fixture]),
    );

    const chrome = await findThreadChrome();
    expect(readPageText(chrome)).toContain("Fix the login bug");
    expect(within(chrome).queryByRole("link", { name: /Write the retry runbook/ })).toBeNull();
  });

  it("shows the workspace's other threads next to the title, in the workspace's order", async () => {
    const workspace = buildEphemeralWorkspace([SESSION_ID, SIBLING_ID]);
    const fixture = buildSessionInWorkspace(workspace.id);
    await openApp(
      fixture,
      buildTwoCompletedTurns(),
      buildThreadWorldRoutes([workspace], [fixture, { ...SIBLING, workspaceId: workspace.id }]),
    );

    const chrome = await findThreadChrome();
    const sibling = within(chrome).getByRole("link", { name: /Write the retry runbook/ });
    expect(sibling.getAttribute("href")).toBe(`/threads/${SIBLING_ID}`);
    const text = readPageText(chrome);
    expect(text.indexOf("Fix the login bug")).toBeLessThan(text.indexOf("Write the retry runbook"));
  });

  it("shows concurrent threads in a main workspace as the same tabs", async () => {
    const workspace = buildPrimaryWorkspace([SESSION_ID, SIBLING_ID]);
    const fixture = buildSessionInWorkspace(workspace.id);
    await openApp(
      fixture,
      buildTwoCompletedTurns(),
      buildThreadWorldRoutes([workspace], [fixture, { ...SIBLING, workspaceId: workspace.id }]),
    );

    const chrome = await findThreadChrome();
    expect(within(chrome).getByRole("link", { name: /Write the retry runbook/ })).toBeDefined();
  });

  it("offers a new thread in the same workspace", async () => {
    const workspace = buildEphemeralWorkspace([SESSION_ID]);
    const fixture = buildSessionInWorkspace(workspace.id);
    await openApp(
      fixture,
      buildTwoCompletedTurns(),
      buildThreadWorldRoutes([workspace], [fixture]),
    );

    const chrome = await findThreadChrome();
    const here = within(chrome).getByRole("link", { name: "+ New thread here" });
    expect(here.getAttribute("href")).toBe(
      `/threads/new?project=${WEBSHOP.id}&workspace=${workspace.id}`,
    );
  });

  it("offers no + New thread here on a thread with no workspace", async () => {
    const fixture = buildSession({ status: "idle", projectId: WEBSHOP.id, workspaceId: null });
    await openApp(fixture, buildTwoCompletedTurns(), buildThreadWorldRoutes([], [fixture]));

    const chrome = await findThreadChrome();
    expect(within(chrome).queryByRole("link", { name: "+ New thread here" })).toBeNull();
  });
});

describe("Draft: a draft joining a workspace", () => {
  it("shows its project in the breadcrumb, comes last in the tab strip, and offers no actions", async () => {
    const workspace = buildEphemeralWorkspace([SESSION_ID]);
    const fixture = buildSession({
      status: "idle",
      projectId: WEBSHOP.id,
      workspaceId: workspace.id,
    });
    const api = stubApi({
      ...buildThreadRoutes(
        fixture,
        buildTwoCompletedTurns(),
        buildThreadWorldRoutes([workspace], [fixture]),
      ),
      "GET /api/v1/connections": { body: { items: [] } },
    });
    await renderApp({
      path: `/threads/new?project=${WEBSHOP.id}&workspace=${workspace.id}`,
      api: api.fetch,
      token: "held",
    });

    const chrome = await findThreadChrome();
    const text = readPageText(chrome);
    expect(text).toContain("webshop /");
    expect(text).toContain("New thread");
    // The draft comes last in the tab strip, after the thread already in the workspace.
    expect(text.indexOf("Fix the login bug")).toBeLessThan(text.indexOf("New thread"));
    // A draft has nothing to act on yet.
    expect(within(chrome).queryByRole("button", { name: "…" })).toBeNull();
    expect(within(chrome).queryByRole("link", { name: "+ New thread here" })).toBeNull();
  });
});

/* ------------------------------------------------------------------
 * The session view of an assistant's session: the session that answers
 * an assistant's conversation, opened from the conversation's Show work
 * link. The user talks to the assistant in its conversation, not here, so
 * the view leads back to the conversation instead of offering a
 * composer. The permission card stays, because a request is answered on
 * the session.
 * ------------------------------------------------------------------ */

const ADA: Assistant = {
  id: "01a06d02-a000-7000-8000-000000000001",
  name: "Ada",
  systemPrompt: "You are a helpful assistant.",
  providerAccountId: SESSION.providerAccountId,
  harnessId: null,
  permissionProfileId: SESSION.permissionProfileId,
  accessMode: "approval-required",
  model: null,
  disallowedTools: [],
  unenforced: [],
  heartbeat: { enabled: false, schedule: "0 7-23 * * *", prompt: "Check in.", target: "web" },
  rotation: { contextFraction: 0.7, maxContextTokens: 200000, dailyAt: "04:00" },
  reply: "turn-end",
  mainConversationId: "01a06d02-c000-7000-8000-000000000001",
  createdAt: "2026-09-08T09:00:00.000Z",
  updatedAt: "2026-09-08T09:00:00.000Z",
};

/** Builds a session that answers Ada's web conversation. */
const buildAssistantSession = (overrides: Partial<Session> = {}): Session =>
  buildSession({
    title: "Answer Ada's conversation",
    kind: "assistant",
    agentId: ADA.id,
    conversationId: "01a06d02-c000-7000-8000-000000000001",
    ...overrides,
  });

/** The routes an assistant's session view may read Ada through: the list or her record. */
const ASSISTANT_ROUTES: Readonly<Record<string, Handler>> = {
  "GET /api/v1/assistants": { body: { items: [ADA] } },
  [`GET /api/v1/assistants/${ADA.id}`]: { body: ADA },
};

/** Returns the header's crumb link, the one outside the sidebar that names Ada. */
const findAssistantCrumb = async (): Promise<HTMLElement> =>
  waitFor(() => {
    const found = screen
      .getAllByRole("link", { name: "Ada" })
      .filter((link) => link.closest("nav") === null)[0];
    if (found === undefined) throw new Error("no Ada crumb link outside the sidebar");
    return found;
  });

describe("Thread: the session view of an assistant's session", () => {
  const REQUEST: SessionRequest = {
    requestId: "req-ada",
    itemId: "tool-ada",
    kind: "command_approval",
    decisions: ["allow", "deny"],
    detail: { command: "ls -la" },
  };

  it("shows Assistants / Ada / as the crumb, the name linking to the assistant's conversation", async () => {
    await openApp(
      buildAssistantSession({ status: "idle" }),
      buildTwoCompletedTurns(),
      ASSISTANT_ROUTES,
    );

    const crumb = await findAssistantCrumb();
    expect(crumb.getAttribute("href")).toBe(`/assistants/${ADA.id}`);
    expect(readPageText(crumb.closest("div"))).toMatch(
      /^Assistants \/ Ada \/ Answer Ada's conversation/,
    );
    expect(readPageText(crumb.closest("div"))).not.toContain("Threads");
  });

  it("renders no composer, and a line that links to the assistant's conversation in its place", async () => {
    await openApp(
      buildAssistantSession({ status: "idle" }),
      buildTwoCompletedTurns(),
      ASSISTANT_ROUTES,
    );

    expect(
      await screen.findByText("This session replies in your conversation with Ada."),
    ).toBeDefined();
    const open = screen.getByRole("link", { name: "Open conversation" });
    expect(open.getAttribute("href")).toBe(`/assistants/${ADA.id}`);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /send/i })).toBeNull();
  });

  // The controller rejects input.update and input.cancel on a conversation's
  // session, because the conversation already shows a queued input as the
  // owner's message.
  it("shows a queued input with no Steer and no Cancel", async () => {
    const fixture = buildAssistantSession({ status: "busy" });
    await openApp(fixture, buildTwoCompletedTurns(), {
      ...ASSISTANT_ROUTES,
      [`GET /api/v1/sessions/${fixture.id}/inputs`]: {
        body: { items: [buildQueuedInput({ sessionId: fixture.id, text: "Book Friday" })] },
      },
    });

    await screen.findByText("Book Friday");
    expect(screen.queryByRole("button", { name: /steer/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
  });

  it("answers a question in the dock's own field, with Previous, because the session has no composer; a pick erases the typed text", async () => {
    const user = userEvent.setup();
    const questions: SessionRequest = {
      requestId: "req-ask",
      itemId: "tool-ask",
      kind: "question",
      detail: {
        questions: [
          {
            question: "Which day?",
            header: "Day",
            options: [{ label: "Monday", description: "" }],
            multiSelect: false,
          },
          { question: "Which hour?", header: "Hour", options: [], multiSelect: false },
        ],
      },
    };
    const fixture = buildAssistantSession({ status: "busy", openRequests: [questions] });
    const api = stubApi({
      ...buildThreadRoutes(fixture, buildTwoCompletedTurns(), ASSISTANT_ROUTES),
      [`POST /api/v1/sessions/${fixture.id}/respond-to-question`]: { body: fixture },
    });
    await renderApp({ path: `/threads/${fixture.id}`, api: api.fetch, token: "held" });

    const field = await screen.findByLabelText("Your own answer");
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    await user.type(field, "some day");
    await user.click(screen.getByRole("radio", { name: (name) => name.startsWith("Monday") }));
    expect(field).toHaveProperty("value", "");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(screen.getByLabelText("Your own answer"), "noon");
    await user.click(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByText("Question 1 of 2")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Send answers" }));

    await waitFor(() => {
      expect(api.calls.find((call) => call.path.endsWith("/respond-to-question"))?.body).toEqual({
        requestId: "req-ask",
        answers: { Day: "Monday", Hour: "noon" },
      });
    });
  });

  it("still shows the permission card for an open request, and sends its answer to session.respondToApprovalRequest", async () => {
    const user = userEvent.setup();
    const fixture = buildAssistantSession({ status: "busy", openRequests: [REQUEST] });
    const api = stubApi({
      ...buildThreadRoutes(fixture, buildTwoCompletedTurns(), ASSISTANT_ROUTES),
      [`POST /api/v1/sessions/${fixture.id}/respond-to-approval-request`]: { body: fixture },
    });
    await renderApp({ path: `/threads/${fixture.id}`, api: api.fetch, token: "held" });

    const allow = buildApprovalCard(REQUEST).rows.find((row) => row.id === "allow")!;
    const describeLine = allow.describeLine.map((part) => part.text).join("");
    await user.click(
      await screen.findByRole("button", {
        name: (name) => name.includes(allow.label) && name.includes(describeLine),
      }),
    );

    await waitFor(() => {
      expect(
        api.calls.find((call) => call.path.endsWith("/respond-to-approval-request")),
      ).toMatchObject({
        method: "POST",
        path: `/api/v1/sessions/${fixture.id}/respond-to-approval-request`,
        body: { requestId: REQUEST.requestId, decision: "allow" },
      });
    });
  });

  // A busy assistant's session can be stopped from its session view, as a
  // thread can from its composer. The interrupt call returns while the agent
  // is still stopping, so the session is still busy; Stop goes away only when
  // the live connection reports the session idle.
  it("offers Stop while the session is busy, calls session.interrupt, and removes Stop once the session is idle", async () => {
    const user = userEvent.setup();
    const fixture = buildAssistantSession({ status: "busy" });
    let current = fixture;
    const { api, live } = await openApp(fixture, buildTwoCompletedTurns(), {
      ...ASSISTANT_ROUTES,
      [`GET /api/v1/sessions/${fixture.id}`]: () => ({ body: current }),
      [`POST /api/v1/sessions/${fixture.id}/interrupt`]: { body: fixture },
    });

    await screen.findByText("This session replies in your conversation with Ada.");
    await user.click(screen.getByRole("button", { name: /^stop$/i }));

    await waitFor(() => {
      expect(
        api.calls.filter(
          (call) =>
            call.method === "POST" && call.path === `/api/v1/sessions/${fixture.id}/interrupt`,
        ),
      ).toHaveLength(1);
    });
    expect(screen.getByRole("button", { name: /^stop$/i })).toBeDefined();

    current = { ...fixture, status: "idle" };
    await waitFor(() => {
      expect(live.topics()).toContain("session");
    });
    act(() => {
      live.push("session", { _tag: "invalidate", ids: [fixture.id], kind: "updated" });
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
    });
  });

  it("keeps Stop gone when the interrupt answers after the session went idle", async () => {
    await checkLateInterruptAnswerKeepsStopGone(
      buildAssistantSession({ status: "busy" }),
      ASSISTANT_ROUTES,
    );
  });

  it("has no Stop control while the session is idle", async () => {
    await openApp(
      buildAssistantSession({ status: "idle" }),
      buildTwoCompletedTurns(),
      ASSISTANT_ROUTES,
    );

    await screen.findByText("This session replies in your conversation with Ada.");
    expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull();
  });

  // A session outlives its assistant, so the view must still open after the
  // assistant is deleted.
  it("still opens after the assistant was deleted, with a plain crumb and no link to a conversation", async () => {
    const fixture = buildAssistantSession({ status: "idle" });
    await openApp(fixture, buildTwoCompletedTurns(), {
      "GET /api/v1/assistants": { body: { items: [] } },
      [`GET /api/v1/assistants/${ADA.id}`]: {
        status: 404,
        body: buildErrorBody("not_found", "No assistant has that id."),
      },
    });

    expect(
      await screen.findByText(
        "This session replied in a conversation with an assistant that was deleted.",
      ),
    ).toBeDefined();
    const chrome = await findThreadChrome();
    expect(readPageText(chrome)).toMatch(/^Assistants \/ Answer Ada's conversation/);
    expect(chrome.firstElementChild?.querySelector("a")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open conversation" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  // The sidebar marks the assistant whose session is open, as it marks the
  // open thread.
  it("marks the assistant's row in the sidebar as the open one", async () => {
    const fixture = buildAssistantSession({ status: "idle" });
    await openApp(fixture, buildTwoCompletedTurns(), {
      ...ASSISTANT_ROUTES,
      "GET /api/v1/sessions": { body: { items: [fixture] } },
    });

    const nav = await screen.findByRole("navigation", { name: "Threads" });
    const row = await within(nav).findByRole("link", { name: /Ada/ });
    await waitFor(() => {
      expect(row.getAttribute("aria-current")).toBe("page");
    });
  });
});

describe("Thread: images", () => {
  const SHOT = {
    id: "01a06d02-6000-7000-8000-000000000001",
    name: "before.png",
    mimeType: "image/png",
    sizeBytes: 2048,
  } as const;
  const SECOND_SHOT = { ...SHOT, id: "01a06d02-6000-7000-8000-000000000002", name: "after.png" };

  it("shows a message of images alone as a bubble of previews, and opens them large", async () => {
    const user = userEvent.setup();
    const at = "2026-09-08T13:00:00.100Z";
    const detail = { text: "", attachments: [SHOT, SECOND_SHOT] };
    const { api } = await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t5", "2026-09-08T13:00:00.000Z"),
        [
          {
            _tag: "item.started",
            eventId: "",
            sessionId: SESSION_ID,
            at,
            turnId: "t5",
            itemId: "u5",
            kind: "user_message",
            detail,
          },
        ],
        buildAssistantMessage("t5", "2026-09-08T13:00:01.000Z", "a5", "Both look fine."),
        buildTurnCompletion("t5", "2026-09-08T13:00:02.000Z"),
      ),
    );

    await user.click(await screen.findByRole("button", { name: "Preview before.png" }));
    const lightbox = screen.getByRole("dialog", { name: "before.png (1/2)" });
    fireEvent.keyDown(lightbox, { key: "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "after.png (2/2)" })).toBeDefined();

    // Each image's bytes are read from the controller for its preview.
    const reads = api.calls.filter((call) => call.path.startsWith("/api/v1/attachments/"));
    expect(new Set(reads.map((call) => call.path))).toEqual(
      new Set([
        `/api/v1/attachments/${SHOT.id}/content`,
        `/api/v1/attachments/${SECOND_SHOT.id}/content`,
      ]),
    );
  });

  it("sends an active thread's images with its input, and empties the shelf once the input is taken", async () => {
    const user = userEvent.setup();
    const { api } = await openApp(buildSession({ status: "idle" }), buildTwoCompletedTurns(), {
      "POST /api/v1/attachments": { status: 201, body: SHOT },
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: INPUT_ID, result: "opened" },
      },
    });

    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await user.upload(picker, [new File(["png"], "before.png", { type: "image/png" })]);
    await user.type(screen.getByRole("textbox"), "Compare these");
    const send = screen.getByRole<HTMLButtonElement>("button", { name: /send/i });
    await waitFor(() => {
      expect(send.disabled).toBe(false);
    });
    await user.click(send);

    await waitFor(() => {
      expect(screen.queryByRole("list", { name: "Attached images" })).toBeNull();
    });
    const input = api.calls.find((call) => call.path === `/api/v1/sessions/${SESSION_ID}/input`);
    expect(input?.body).toEqual({ text: "Compare these", attachments: [SHOT.id] });
  });

  it("shows a queued input's images as thumbnails beside its text", async () => {
    await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: {
        body: { items: [buildQueuedInput({ text: "", attachments: [SHOT, SECOND_SHOT] })] },
      },
    });

    const thumbnails = await screen.findByLabelText("2 images");
    expect(within(thumbnails).getByAltText("before.png")).toBeDefined();
    expect(within(thumbnails).getByAltText("after.png")).toBeDefined();
  });
});

/** The session whose agent sends messages into the thread under test. */
const SENDER = buildSession({
  id: "01a06d02-b100-7000-8000-000000000077",
  title: "Fix EU checkout",
});

/**
 * Builds one turn the owner opened at 10:00 with "Fix the login bug", into
 * which `SENDER`'s agent then steered "The 3DS fix is merged".
 */
const buildTurnWithAgentMessage = (senderSessionId: string = SENDER.id): TranscriptRow[] =>
  buildTranscript(
    buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
    buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
    buildUserMessage("t1", "2026-09-08T10:00:02.000Z", "u2", "The 3DS fix is merged", {
      steered: true,
      senderSessionId,
    }),
    buildAssistantMessage("t1", "2026-09-08T10:00:03.000Z", "a1", "Rebasing on main."),
    buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
  );

/** Counts the reads of one session the app has made so far. */
const countSessionReads = (calls: readonly Call[], id: string): number =>
  calls.filter((call) => call.method === "GET" && call.path === `/api/v1/sessions/${id}`).length;

describe("Thread: a message another agent sent", () => {
  it("names the sender of a message on its way into the session, under its bubble", async () => {
    await openApp(buildSession({ status: "starting" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: {
        body: {
          items: [
            buildQueuedInput({
              actor: `session:${SENDER.id}`,
              sentAt: "2026-09-08T10:02:00.010Z",
            }),
          ],
        },
      },
    });

    const agentMessage = await screen.findByRole("group", {
      name: "Message from Fix EU checkout",
    });
    expect(readPageText(agentMessage)).toBe(
      "Also check the logsSent by Fix EU checkout · sending…",
    );
  });

  it("draws the HTML in an agent's message while it is still sending", async () => {
    await openApp(buildSession({ status: "starting" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: {
        body: {
          items: [
            buildQueuedInput({
              actor: `session:${SENDER.id}`,
              text: "Check <b>now</b>",
              sentAt: "2026-09-08T10:02:00.010Z",
            }),
          ],
        },
      },
    });

    const agentMessage = await screen.findByRole("group", { name: "Message from Fix EU checkout" });
    expect(within(agentMessage).getByText("now").tagName).toBe("STRONG");
  });

  it("draws the owner's message and a steered agent message as two bubbles, the agent's naming its sender with a link to its thread", async () => {
    await openApp(buildSession({ status: "idle" }), buildTurnWithAgentMessage(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER },
    });

    const agentMessage = await screen.findByRole("group", {
      name: "Message from Fix EU checkout",
    });
    expect(readPageText(agentMessage)).toBe(
      "The 3DS fix is mergedSent by Fix EU checkout · steered",
    );
    const link = within(agentMessage).getByRole("link", { name: "Fix EU checkout" });
    expect(link.getAttribute("href")).toBe(`/threads/${SENDER.id}`);

    // The owner's message is its own bubble, outside the agent's message,
    // with no sender line and no steered mark.
    const ownerText = screen.getByText("Fix the login bug", { selector: "p" });
    expect(agentMessage.contains(ownerText)).toBe(false);
    expect(ownerText.closest('[role="group"]')).toBeNull();
    expect(screen.getAllByText(/^Sent by/)).toHaveLength(1);
    expect(screen.getAllByText(/steered$/)).toHaveLength(1);
  });

  it("draws the HTML in an agent's message, though the owner's own HTML shows as typed", async () => {
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Run <b>this</b>"),
        buildUserMessage("t1", "2026-09-08T10:00:02.000Z", "u2", "Merge <b>now</b>", {
          steered: true,
          senderSessionId: SENDER.id,
        }),
        buildAssistantMessage("t1", "2026-09-08T10:00:03.000Z", "a1", "Done."),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
      { [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER } },
    );

    const agentMessage = await screen.findByRole("group", { name: "Message from Fix EU checkout" });
    expect(within(agentMessage).getByText("now").tagName).toBe("STRONG");
    expect(screen.getByText("Run <b>this</b>", { selector: "p" })).toBeTruthy();
  });

  it("marks the owner's own steered message as steered, with no sender line", async () => {
    await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "Fix the login bug"),
        buildUserMessage("t1", "2026-09-08T10:00:02.000Z", "u2", "Also the logout", {
          steered: true,
        }),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
    );

    const steered = await screen.findByText("Also the logout", { selector: "p" });
    expect(steered.closest('[role="group"]')).toBeNull();
    expect(screen.getAllByText("steered")).toHaveLength(1);
    expect(screen.queryByText(/^Sent by/)).toBeNull();
  });

  it("names a sender that cannot be read as another agent, with no link and no error", async () => {
    await openApp(buildSession({ status: "idle" }), buildTurnWithAgentMessage(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: {
        status: 404,
        body: buildErrorBody("not_found", "No session has that id."),
      },
    });

    const agentMessage = await screen.findByRole("group", {
      name: "Message from another agent",
    });
    expect(readPageText(agentMessage)).toBe("The 3DS fix is mergedSent by another agent · steered");
    expect(within(agentMessage).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(readPageText()).toContain("Rebasing on main.");
  });

  it("names a sender that answers an assistant's conversation by the assistant, linking to its page", async () => {
    const sender = buildAssistantSession({ id: SENDER.id });
    await openApp(buildSession({ status: "idle" }), buildTurnWithAgentMessage(), {
      ...ASSISTANT_ROUTES,
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: sender },
    });

    const agentMessage = await screen.findByRole("group", { name: "Message from Ada" });
    const link = within(agentMessage).getByRole("link", { name: "Ada" });
    expect(link.getAttribute("href")).toBe(`/assistants/${ADA.id}`);
  });

  it("reads each sender once, however many messages it sent", async () => {
    const { api } = await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(
        buildTurnStart("t1", "2026-09-08T10:00:00.000Z"),
        buildUserMessage("t1", "2026-09-08T10:00:00.100Z", "u1", "First note", {
          senderSessionId: SENDER.id,
        }),
        buildUserMessage("t1", "2026-09-08T10:00:02.000Z", "u2", "Second note", {
          steered: true,
          senderSessionId: SENDER.id,
        }),
        buildTurnCompletion("t1", "2026-09-08T10:00:05.000Z"),
      ),
      { [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER } },
    );

    expect(
      await screen.findAllByRole("group", { name: "Message from Fix EU checkout" }),
    ).toHaveLength(2);
    expect(countSessionReads(api.calls, SENDER.id)).toBe(1);
  });
});

describe("Thread: an agent message that arrives while the thread is open", () => {
  it("draws the message at once and adds its sender when the sender's read answers, never holding up the transcript", async () => {
    let answer = (): void => {};
    const { live } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: () =>
        new Promise((resolve) => {
          answer = () => resolve({ body: SENDER });
        }),
    });
    await waitFor(() => {
      expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
    });

    act(() => {
      live.push(buildSessionStreamTopic(SESSION_ID), {
        _tag: "delta",
        items: buildUserMessage("t2", "2026-09-08T10:01:02.000Z", "u3", "The 3DS fix is merged", {
          steered: true,
          senderSessionId: SENDER.id,
        }).map((event, index) =>
          buildTranscriptRow(16 + index, { ...event, eventId: `e${16 + index}` }),
        ),
        cursor: "17",
      });
    });

    // The message and the rest of the transcript show while the sender is
    // read; only the sender line waits.
    await screen.findByText("The 3DS fix is merged", { selector: "p" });
    expect(readPageText()).toContain("Added a test too.");
    expect(screen.queryByText(/^Sent by/)).toBeNull();
    // Until its sender is known, the message is no group, since a group with
    // no name tells a screen reader nothing.
    expect(screen.queryByRole("group")).toBeNull();

    answer();
    const agentMessage = await screen.findByRole("group", { name: "Message from Fix EU checkout" });
    expect(within(agentMessage).getByRole("link", { name: "Fix EU checkout" })).toBeDefined();
  });
});

describe("Thread: a sender whose read is slow or fails", () => {
  /** A message `SENDER`'s agent queued into the busy thread. */
  const AGENT_INPUT = buildQueuedInput({ actor: `session:${SENDER.id}`, text: "Tag the release" });

  it("opens the thread while the sender's read gets no answer, and names the sender once it answers", async () => {
    let answer = (): void => {};
    // `openApp` resolves once the loaders have, so this test times out if a
    // loader waits for the sender without a limit. The loader gives up on it
    // after a second.
    await openApp(buildSession({ status: "busy" }), buildTurnWithAgentMessage(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: () =>
        new Promise((resolve) => {
          answer = () => resolve({ body: SENDER });
        }),
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: { body: { items: [AGENT_INPUT] } },
    });

    // The transcript shows. The queued row starts with "From" and a
    // placeholder, so it never reads as the owner's, and the message has no
    // sender line yet.
    expect(await screen.findByText("Rebasing on main.")).toBeDefined();
    const row = screen.getByText("Tag the release").parentElement;
    expect(readPageText(row)).toBe("From … · Tag the releaseSteerCancel");
    expect(screen.queryByText(/^Sent by/)).toBeNull();

    answer();
    await waitFor(() => {
      expect(readPageText(row)).toBe("From Fix EU checkout · Tag the releaseSteerCancel");
    });
    const agentMessage = await screen.findByRole("group", { name: "Message from Fix EU checkout" });
    expect(readPageText(agentMessage)).toBe(
      "The 3DS fix is mergedSent by Fix EU checkout · steered",
    );
  });

  it("opens the thread while the queued inputs' read gets no answer, and shows them once it answers", async () => {
    let answer = (): void => {};
    // `openApp` resolves once the loaders have, so this test times out if the
    // loader waits for the queued inputs without a limit.
    await openApp(buildSession({ status: "busy" }), buildTurnWithAgentMessage(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: () =>
        new Promise((resolve) => {
          answer = () => resolve({ body: { items: [AGENT_INPUT] } });
        }),
    });

    expect(await screen.findByText("Rebasing on main.")).toBeDefined();
    expect(screen.queryByText("Tag the release")).toBeNull();

    answer();
    const row = (await screen.findByText("Tag the release")).parentElement;
    await waitFor(() => {
      expect(readPageText(row)).toBe("From Fix EU checkout · Tag the releaseSteerCancel");
    });
  });

  it("reads a sender whose read failed only once, however often its messages mount or the window is focused", async () => {
    const { api, router } = await openApp(
      buildSession({ status: "idle" }),
      buildTurnWithAgentMessage(),
      {
        [`GET /api/v1/sessions/${SENDER.id}`]: {
          status: 500,
          body: buildErrorBody("internal", "The session could not be read."),
        },
      },
    );
    await screen.findByRole("group", { name: "Message from another agent" });

    // Leaving the thread and opening it again runs its loader again and
    // mounts its message again.
    for (let visit = 0; visit < 3; visit += 1) {
      await act(async () => {
        await router.navigate({ to: "/" });
      });
      await act(async () => {
        await router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } });
      });
      await screen.findByRole("group", { name: "Message from another agent" });
    }
    // Focusing the window again does not read it either. A read focus started
    // would be sent within the wait.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    focusManager.setFocused(undefined);
    expect(countSessionReads(api.calls, SENDER.id)).toBe(1);
  });
});

describe("Thread: a queued message another agent sent", () => {
  /** A message `SENDER`'s agent queued into the busy thread. */
  const AGENT_INPUT = buildQueuedInput({
    actor: `session:${SENDER.id}`,
    text: "The 3DS fix is merged",
  });

  it("starts the agent's row with From and a link to the sender, and leaves the owner's row as it is", async () => {
    await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: {
        body: {
          items: [buildQueuedInput({ id: "01a06d02-5000-7000-8000-000000000002" }), AGENT_INPUT],
        },
      },
    });

    const link = await screen.findByRole("link", { name: "Fix EU checkout" });
    expect(link.getAttribute("href")).toBe(`/threads/${SENDER.id}`);
    expect(readPageText(link.parentElement)).toBe("From Fix EU checkout");
    // A name too long for the row is cut, so its whole text is the tooltip.
    expect(link.getAttribute("title")).toBe("Fix EU checkout");
    expect(readPageText()).toContain("From Fix EU checkout · The 3DS fix is merged");
    // The owner's row has no sender.
    expect(screen.getAllByText(/^From/)).toHaveLength(1);
    expect(screen.getByText("Also check the logs").previousElementSibling).toBeNull();
  });

  it("names the sender at the row's first paint, because the loader waited for its read", async () => {
    await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      // The sender answers after the thread's own reads, but well inside the
      // loader's wait.
      [`GET /api/v1/sessions/${SENDER.id}`]: () =>
        new Promise((resolve) => setTimeout(() => resolve({ body: SENDER }), 50)),
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: { body: { items: [AGENT_INPUT] } },
    });

    // `openApp` resolves once the loaders have, so nothing is awaited here: a
    // row whose sender the loader did not wait for would show "From …".
    const row = screen.getByText("The 3DS fix is merged").parentElement;
    expect(readPageText(row)).toBe("From Fix EU checkout · The 3DS fix is mergedSteerCancel");
  });

  it("starts the row with From another agent when the sender cannot be read", async () => {
    await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: {
        status: 403,
        body: buildErrorBody("forbidden", "The caller may not read that session."),
      },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: { body: { items: [AGENT_INPUT] } },
    });

    const row = (await screen.findByText("The 3DS fix is merged")).parentElement;
    await waitFor(() => {
      expect(readPageText(row)).toBe("From another agent · The 3DS fix is mergedSteerCancel");
    });
    expect(within(row!).queryByRole("link")).toBeNull();
  });

  it.each([
    ["Steer", "POST", `/api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}/steer`],
    ["Cancel", "DELETE", `/api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}`],
  ] as const)("lets the owner %s the agent's queued row", async (label, method, path) => {
    const user = userEvent.setup();
    let acted = false;
    const { api } = await openApp(buildSession({ status: "busy" }), buildTwoCompletedTurns(), {
      [`GET /api/v1/sessions/${SENDER.id}`]: { body: SENDER },
      [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: () => ({
        body: { items: acted ? [] : [AGENT_INPUT] },
      }),
      [`POST /api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}/steer`]: () => {
        acted = true;
        return { body: { inputId: INPUT_ID, result: "steered" } };
      },
      [`DELETE /api/v1/sessions/${SESSION_ID}/inputs/${INPUT_ID}`]: () => {
        acted = true;
        return { body: { ...AGENT_INPUT, status: "cancelled" } };
      },
    });

    await screen.findByRole("link", { name: "Fix EU checkout" });
    await user.click(screen.getByRole("button", { name: label }));

    await waitFor(() => {
      expect(api.calls.some((call) => call.method === method && call.path === path)).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("The 3DS fix is merged")).toBeNull();
    });
  });
});

describe("Thread: the MCP servers of the + menu", () => {
  const SERVER_NAMES = (servers: readonly { readonly name: string }[]) =>
    servers.map((server) => server.name);

  /**
   * Opens a thread that has `servers`, on a stub controller that holds the
   * session: a `session.update` replaces its list, as the controller does.
   */
  const openServersThread = async (
    servers: readonly (typeof MCP_SERVERS)[number][],
    extra: Readonly<Record<string, Handler>> = {},
    rows: readonly TranscriptRow[] = [],
  ) => {
    const state = {
      session: buildSession({ status: "idle", mcpServers: buildSessionServers(servers) }),
    };
    const app = await openApp(state.session, rows, {
      ...buildMcpServerRoutes(),
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: state.session }),
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: (call) => {
        const { mcpServerIds } = call.body as { mcpServerIds: string[] };
        state.session = {
          ...state.session,
          mcpServers: buildSessionServers(
            mcpServerIds.map((id) => MCP_SERVERS.find((server) => server.id === id)!),
          ),
        };
        return { body: state.session };
      },
      ...extra,
    });
    return { ...app, state };
  };

  const readUpdates = (api: { readonly calls: readonly Call[] }) =>
    api.calls.filter(
      (call) => call.method === "PATCH" && call.path === `/api/v1/sessions/${SESSION_ID}`,
    );

  const readServerReads = (api: { readonly calls: readonly Call[] }) =>
    api.calls.filter((call) => call.path === "/api/v1/mcp-servers").length;

  it("reads no servers and holds no topic for a thread with none, until the MCP row opens", async () => {
    const user = userEvent.setup();
    const { api, live } = await openServersThread([]);
    await screen.findByRole("button", { name: "Add to thread" });

    expect(readServerReads(api)).toBe(0);
    expect(live.topics()).not.toContain("mcpServer");

    // The `+` menu is also how an image is attached: opening it reads nothing.
    const menu = await openPlusMenu(user);
    const row = within(menu).getByRole("button", { name: /MCP servers/ });
    // With no server the row says so without reading them.
    expect(row.textContent).toContain("none");
    expect(readServerReads(api)).toBe(0);
    expect(live.topics()).not.toContain("mcpServer");

    await user.click(row);
    await screen.findByRole("dialog", { name: "Servers of this thread" });
    // The read, and the one more on the topic's first push.
    await waitFor(() => {
      expect(readServerReads(api)).toBe(2);
    });
    expect(live.topics()).toContain("mcpServer");

    await user.keyboard("{Escape}{Escape}");
    await waitFor(() => {
      expect(live.topics()).not.toContain("mcpServer");
    });
  });

  it("reads the servers when a thread that has some opens, shows their number, and holds the topic", async () => {
    const user = userEvent.setup();
    const { api, live } = await openServersThread([S_SENTRY_WORK, S_NOTION]);

    await waitFor(() => {
      expect(live.topics()).toContain("mcpServer");
    });
    await waitFor(() => {
      expect(readServerReads(api)).toBeGreaterThanOrEqual(1);
    });

    const menu = await openPlusMenu(user);
    expect(within(menu).getByRole("button", { name: /MCP servers/ }).textContent).toContain("2");
    // No red dot: nothing needs sign-in.
    expect(screen.getByRole("button", { name: "Add to thread" })).toBeDefined();
  });

  it("shows '1 needs sign-in' in the failure colour and a red dot on the + while a server of the thread needs it", async () => {
    const user = userEvent.setup();
    await openServersThread([S_LINEAR, S_NOTION]);

    // The button's name says so with the menu closed, which is where the red dot shows.
    await screen.findByRole("button", { name: "Add to thread, a server needs sign-in" });
    const menu = await openPlusMenu(user);
    const note = within(within(menu).getByRole("button", { name: /MCP servers/ })).getByText(
      "1 needs sign-in",
    );
    expect(note.className).toContain("text-fail");
  });

  it("lists the thread's own servers first and keeps the order while the user switches", async () => {
    const user = userEvent.setup();
    await openServersThread([S_GITHUB]);

    const submenu = await openServersSubmenu(user);

    // Eight names are offered; Figma is switched off in Settings, so it waits in the picker.
    expect(readSubmenuSwitches(submenu)).toEqual([
      { name: "github", on: true },
      { name: "sentry", on: false },
      { name: "linear", on: false },
      { name: "notion", on: false },
      { name: "grafana", on: false },
      { name: "context7", on: false },
      { name: "datadog", on: false },
      { name: "stripe", on: false },
    ]);
    expect(within(submenu).getByRole("button", { name: "1 more server…" })).toBeDefined();

    // Switching Stripe on and GitHub off moves no row.
    await user.click(within(submenu).getByRole("switch", { name: "stripe in this thread" }));
    await waitFor(() => {
      expect(
        within(submenu)
          .getByRole("switch", { name: "stripe in this thread" })
          .getAttribute("aria-checked"),
      ).toBe("true");
    });
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));
    await waitFor(() => {
      expect(
        within(submenu)
          .getByRole("switch", { name: "github in this thread" })
          .getAttribute("aria-checked"),
      ).toBe("false");
    });
    expect(SERVER_NAMES(readSubmenuSwitches(submenu))).toEqual([
      "github",
      "sentry",
      "linear",
      "notion",
      "grafana",
      "context7",
      "datadog",
      "stripe",
    ]);
  });

  it("shows all nine servers of a thread that has nine, with no 'more' row", async () => {
    const user = userEvent.setup();
    await openServersThread([
      S_SENTRY_WORK,
      S_LINEAR,
      S_NOTION,
      S_GITHUB,
      S_GRAFANA,
      MCP_SERVERS.find((server) => server.name === "context7")!,
      S_DATADOG,
      S_STRIPE,
      // Switched off in Settings, but the thread has it, so it stays on the list.
      S_FIGMA,
    ]);

    const submenu = await openServersSubmenu(user);

    expect(readSubmenuSwitches(submenu)).toHaveLength(9);
    expect(within(submenu).queryByRole("button", { name: /more server/ })).toBeNull();
  });

  it("writes one session.update with the current list for a switch, and the list it started from for the reset", async () => {
    const user = userEvent.setup();
    const { api } = await openServersThread([S_SENTRY_WORK, S_NOTION]);

    const submenu = await openServersSubmenu(user);
    expect(readPageText(submenu)).toContain(
      "A thread in no project starts with no servers. Switch on what this one needs.",
    );
    // The thread started with none, and now has two, so the list can go back.
    expect(within(submenu).getByRole("button", { name: "Switch all off" })).toBeDefined();
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));

    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(1);
    });
    expect(readUpdates(api)[0]!.body).toEqual({
      mcpServerIds: [S_SENTRY_WORK.id, S_NOTION.id, S_GITHUB.id],
    });
    // The session is read again, so the switch shows the stored list.
    await waitFor(() => {
      expect(
        within(submenu)
          .getByRole("switch", { name: "github in this thread" })
          .getAttribute("aria-checked"),
      ).toBe("true");
    });

    await user.click(await within(submenu).findByRole("button", { name: "Switch all off" }));
    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(2);
    });
    expect(readUpdates(api)[1]!.body).toEqual({ mcpServerIds: [] });
  });

  it("swaps the account of a name in one write, in the old account's place", async () => {
    const user = userEvent.setup();
    const { api } = await openServersThread([S_SENTRY_WORK, S_NOTION]);

    const submenu = await openServersSubmenu(user);
    // Two accounts are one row, and its select names them by their Connection's label.
    expect(readSubmenuSwitches(submenu).filter((row) => row.name === "sentry")).toHaveLength(1);
    const account = within(submenu).getByRole<HTMLSelectElement>("combobox", {
      name: "Account of sentry",
    });
    expect([...account.options].map((option) => option.textContent)).toEqual(["hobby", "work"]);
    expect(account.value).toBe(S_SENTRY_WORK.id);

    await user.selectOptions(account, S_SENTRY_HOBBY.id);

    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(1);
    });
    expect(readUpdates(api)[0]!.body).toEqual({
      mcpServerIds: [S_SENTRY_HOBBY.id, S_NOTION.id],
    });
  });

  it("ignores the controls while a write runs, then works again", async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let current = [S_NOTION.id];
    const { api } = await openServersThread([S_NOTION], {
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: async (call) => {
        await held;
        current = (call.body as { mcpServerIds: string[] }).mcpServerIds;
        return {
          body: buildSession({
            status: "idle",
            mcpServers: buildSessionServers(
              current.map((id) => MCP_SERVERS.find((server) => server.id === id)!),
            ),
          }),
        };
      },
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({
        body: buildSession({
          status: "idle",
          mcpServers: buildSessionServers(
            current.map((id) => MCP_SERVERS.find((server) => server.id === id)!),
          ),
        }),
      }),
    });

    const submenu = await openServersSubmenu(user);
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));
    await waitFor(() => {
      expect(
        within(submenu)
          .getByRole("switch", { name: "github in this thread" })
          .getAttribute("aria-disabled"),
      ).toBe("true");
    });
    await user.click(within(submenu).getByRole("switch", { name: "stripe in this thread" }));
    expect(readUpdates(api)).toHaveLength(1);

    release();
    await waitFor(() => {
      expect(
        within(submenu)
          .getByRole("switch", { name: "github in this thread" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true");
    });
    await user.click(within(submenu).getByRole("switch", { name: "stripe in this thread" }));
    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(2);
    });
    // The second write starts from the list the first one stored.
    expect(readUpdates(api)[1]!.body).toEqual({
      mcpServerIds: [S_NOTION.id, S_GITHUB.id, S_STRIPE.id],
    });
  });

  it("shows a refusal under the menu and leaves the list as the controller holds it", async () => {
    const user = userEvent.setup();
    const { api } = await openServersThread([S_NOTION], {
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: {
        status: 403,
        body: {
          error: {
            code: "forbidden",
            message: "Changing a thread's servers needs mcp.manage.",
            details: { grant: "mcp.manage" },
          },
        },
      },
    });

    const submenu = await openServersSubmenu(user);
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));

    expect((await within(submenu).findByRole("alert")).textContent).toBe(
      "Changing a thread's servers needs mcp.manage.",
    );
    expect(readUpdates(api)).toHaveLength(1);
    await waitFor(() => {
      expect(
        within(submenu)
          .getByRole("switch", { name: "github in this thread" })
          .getAttribute("aria-checked"),
      ).toBe("false");
    });
  });

  /** Returns the answers of a controller whose `session.update` waits on `gate`, then answers with `refusal` or applies the list. */
  const holdUpdate = (
    state: { session: Session },
    gate: Promise<void>,
    refusal?: { readonly status: number; readonly body: unknown },
  ): Record<string, Handler> => ({
    [`PATCH /api/v1/sessions/${SESSION_ID}`]: async (call) => {
      await gate;
      if (refusal !== undefined) return refusal;
      const { mcpServerIds } = call.body as { mcpServerIds: string[] };
      state.session = {
        ...state.session,
        mcpServers: buildSessionServers(
          mcpServerIds.map((id) => MCP_SERVERS.find((server) => server.id === id)!),
        ),
      };
      return { body: state.session };
    },
  });

  it("shows a refusal that arrives after the menu was closed when the menu opens again", async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = { session: buildSession({ status: "idle", mcpServers: [] }) };
    const { api } = await openServersThread(
      [S_NOTION],
      holdUpdate(state, gate, {
        status: 403,
        body: {
          error: {
            code: "forbidden",
            message: "Changing a thread's servers needs mcp.manage.",
            details: { grant: "mcp.manage" },
          },
        },
      }),
    );

    const first = await openServersSubmenu(user);
    await user.click(within(first).getByRole("switch", { name: "github in this thread" }));
    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(1);
    });
    await user.keyboard("{Escape}{Escape}");
    release();
    await waitFor(() => {
      expect(
        api.calls.filter(
          (call) => call.method === "GET" && call.path === `/api/v1/sessions/${SESSION_ID}`,
        ).length,
      ).toBeGreaterThan(1);
    });

    const reopened = await openServersSubmenu(user);

    expect((await within(reopened).findByRole("alert")).textContent).toBe(
      "Changing a thread's servers needs mcp.manage.",
    );
  });

  it("keeps a refusal through closing the menu, the handoff to the picker, and opening them again, until the next write", async () => {
    const user = userEvent.setup();
    const MESSAGE = "Changing a thread's servers needs mcp.manage.";
    const { api } = await openServersThread([S_NOTION, S_GITHUB], {
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: {
        status: 403,
        body: { error: { code: "forbidden", message: MESSAGE, details: { grant: "mcp.manage" } } },
      },
    });
    const submenu = await openServersSubmenu(user);
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));
    await within(submenu).findByRole("alert");

    // The handoff closes the menu and opens the picker, which shows the same refusal.
    await user.click(within(submenu).getByRole("button", { name: /more servers?…$/ }));
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    expect((await within(picker).findByRole("alert")).textContent).toBe(MESSAGE);

    // Closing the picker keeps it for the next time the menu opens.
    await user.click(within(picker).getByRole("button", { name: "Done" }));
    const reopened = await openServersSubmenu(user);
    expect((await within(reopened).findByRole("alert")).textContent).toBe(MESSAGE);
    expect(readUpdates(api)).toHaveLength(1);
  });

  it.each([
    [
      "invalid",
      { status: 400, body: buildErrorBody("validation", "A server in the list does not exist.") },
      true,
    ],
    [
      "forbidden",
      {
        status: 403,
        body: buildErrorBody("forbidden", "Changing a thread's servers needs mcp.manage."),
      },
      false,
    ],
  ] as const)(
    "reads the thread again after a refusal as %s, and the servers too only when it is invalid",
    async (_kind, refusal, readsServers) => {
      const user = userEvent.setup();
      const { api, live } = await openServersThread([S_NOTION], {
        [`PATCH /api/v1/sessions/${SESSION_ID}`]: refusal,
      });
      const submenu = await openServersSubmenu(user);
      await waitFor(() => {
        expect(live.topics()).toContain("mcpServer");
      });
      // The topic's first push reads the servers once more; the count is taken after it.
      await waitFor(() => {
        expect(readServerReads(api)).toBe(2);
      });
      const sessionReads = () =>
        api.calls.filter(
          (call) => call.method === "GET" && call.path === `/api/v1/sessions/${SESSION_ID}`,
        ).length;
      const before = sessionReads();

      await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));

      await waitFor(() => {
        expect(sessionReads()).toBeGreaterThan(before);
      });
      if (readsServers) {
        await waitFor(() => {
          expect(readServerReads(api)).toBeGreaterThan(2);
        });
      } else {
        expect(readServerReads(api)).toBe(2);
      }
    },
  );

  it("keeps the switches disabled after a saved write whose list could not be read again, until a read succeeds", async () => {
    const user = userEvent.setup();
    const reads = { fail: false };
    const state = {
      session: buildSession({ status: "idle", mcpServers: buildSessionServers([S_NOTION]) }),
    };
    const { api } = await openApp(state.session, [], {
      ...buildMcpServerRoutes(),
      [`GET /api/v1/sessions/${SESSION_ID}`]: () =>
        reads.fail
          ? { status: 500, body: buildErrorBody("internal", "The session could not be read.") }
          : { body: state.session },
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: (call) => {
        const { mcpServerIds } = call.body as { mcpServerIds: string[] };
        state.session = {
          ...state.session,
          mcpServers: buildSessionServers(
            mcpServerIds.map((id) => MCP_SERVERS.find((server) => server.id === id)!),
          ),
        };
        return { body: state.session };
      },
    });
    const submenu = await openServersSubmenu(user);
    reads.fail = true;
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));

    expect((await within(submenu).findByRole("alert")).textContent).toBe(
      "Saved, but the list could not be read again.",
    );
    // The cache still holds the list from before the write, so a second change would undo the first.
    const stripe = within(submenu).getByRole("switch", { name: "stripe in this thread" });
    expect(stripe.getAttribute("aria-disabled")).toBe("true");
    await user.click(stripe);
    expect(readUpdates(api)).toHaveLength(1);

    reads.fail = false;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => {
      expect(stripe.getAttribute("aria-disabled")).not.toBe("true");
    });
    expect(within(submenu).queryByRole("alert")).toBeNull();
    await user.click(stripe);
    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(2);
    });
    expect(readUpdates(api)[1]!.body).toEqual({
      mcpServerIds: [S_NOTION.id, S_GITHUB.id, S_STRIPE.id],
    });
  });

  it("lets the thread's own switches work when its project cannot be read, and offers no reset", async () => {
    const user = userEvent.setup();
    const session = buildSession({
      status: "idle",
      projectId: WEBSHOP.id,
      mcpServers: buildSessionServers([S_NOTION]),
    });
    const { api } = await openApp(session, [], {
      ...buildMcpServerRoutes(),
      "GET /api/v1/projects": { body: { items: [] } },
      [`GET /api/v1/projects/${WEBSHOP.id}`]: {
        status: 404,
        body: buildErrorBody("not_found", "The project does not exist."),
      },
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: { body: session },
    });

    const submenu = await openServersSubmenu(user);

    await within(submenu).findByText(
      "Where this list started could not be read (The project does not exist.). Changes are for this thread only.",
    );
    expect(within(submenu).queryByRole("button", { name: /^Back to / })).toBeNull();
    await user.click(within(submenu).getByRole("switch", { name: "github in this thread" }));
    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(1);
    });
    expect(readUpdates(api)[0]!.body).toEqual({ mcpServerIds: [S_NOTION.id, S_GITHUB.id] });
  });

  it("keeps the account choice, the switches and the way back aria-disabled while a write runs, and ignores presses on them", async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = {
      session: buildSession({
        status: "idle",
        projectId: WEBSHOP.id,
        mcpServers: buildSessionServers([S_SENTRY_WORK]),
      }),
    };
    const { api } = await openApp(state.session, [], {
      ...buildMcpServerRoutes(),
      "GET /api/v1/projects": {
        body: { items: [{ ...WEBSHOP, mcpServerIds: [S_NOTION.id] }] },
      },
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: state.session }),
      [`PATCH /api/v1/sessions/${SESSION_ID}`]: async () => {
        await held;
        return { body: state.session };
      },
    });
    const submenu = await openServersSubmenu(user);
    const account = () =>
      within(submenu).getByRole<HTMLSelectElement>("combobox", { name: "Account of sentry" });
    const wayBack = () => within(submenu).getByRole("button", { name: "Back to webshop's list" });
    const notion = () => within(submenu).getByRole("switch", { name: "notion in this thread" });

    await user.selectOptions(account(), S_SENTRY_HOBBY.id);

    await waitFor(() => {
      expect(account().getAttribute("aria-disabled")).toBe("true");
    });
    expect(notion().getAttribute("aria-disabled")).toBe("true");
    expect(wayBack().getAttribute("aria-disabled")).toBe("true");
    await user.click(wayBack());
    await user.click(notion());
    expect(readUpdates(api)).toHaveLength(1);
    // The picker, which opens from the menu, holds the same list and is held too.
    await user.click(within(submenu).getByRole("button", { name: /more servers?…$/ }));
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    expect(
      within(picker)
        .getByRole("button", { name: "Back to webshop's list" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(picker).getByRole("checkbox", { name: "notion" }).getAttribute("aria-disabled"),
    ).toBe("true");

    release();
    await waitFor(() => {
      expect(
        within(picker)
          .getByRole("button", { name: "Back to webshop's list" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true");
    });
    expect(readUpdates(api)).toHaveLength(1);
  });

  it("reads a project that is not on the first page by its id, and starts from its list", async () => {
    const user = userEvent.setup();
    const beyondFirstPage: Project = { ...WEBSHOP, mcpServerIds: [S_SENTRY_WORK.id] };
    const state = {
      session: buildSession({
        status: "idle",
        projectId: WEBSHOP.id,
        mcpServers: buildSessionServers([S_NOTION]),
      }),
    };
    const { api } = await openApp(state.session, [], {
      ...buildMcpServerRoutes(),
      "GET /api/v1/projects": { body: { items: [] } },
      [`GET /api/v1/projects/${WEBSHOP.id}`]: { body: beyondFirstPage },
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: state.session }),
    });

    const submenu = await openServersSubmenu(user);

    // The foot and the reset name the thread's project, not the default list.
    await within(submenu).findByText(
      "Starts from webshop's list. Changes are for this thread only.",
    );
    expect(within(submenu).getByRole("button", { name: "Back to webshop's list" })).toBeDefined();
    expect(api.calls.filter((call) => call.path === `/api/v1/projects/${WEBSHOP.id}`)).toHaveLength(
      1,
    );
  });

  it("offers no reset once a refresh of the project beyond the first page failed, though an earlier read succeeded", async () => {
    const user = userEvent.setup();
    const beyondFirstPage: Project = { ...WEBSHOP, mcpServerIds: [S_SENTRY_WORK.id] };
    let failing = false;
    const { queryClient } = await openApp(
      buildSession({
        status: "idle",
        projectId: WEBSHOP.id,
        mcpServers: buildSessionServers([S_NOTION]),
      }),
      [],
      {
        ...buildMcpServerRoutes(),
        "GET /api/v1/projects": { body: { items: [] } },
        [`GET /api/v1/projects/${WEBSHOP.id}`]: () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", "The project could not be read.") }
            : { body: beyondFirstPage },
      },
    );
    const submenu = await openServersSubmenu(user);
    await within(submenu).findByRole("button", { name: "Back to webshop's list" });

    failing = true;
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.project(WEBSHOP.id) }));

    await within(submenu).findByText(
      "Where this list started could not be read (The project could not be read.). Changes are for this thread only.",
    );
    expect(within(submenu).queryByRole("button", { name: /^Back to/ })).toBeNull();
    expect(
      within(submenu)
        .getByRole("switch", { name: "notion in this thread" })
        .getAttribute("aria-disabled"),
    ).not.toBe("true");
  });

  it("offers no reset once a refresh of the projects failed, though an earlier read listed the project", async () => {
    const user = userEvent.setup();
    const listed: Project = { ...WEBSHOP, mcpServerIds: [S_SENTRY_WORK.id] };
    let failing = false;
    const { queryClient } = await openApp(
      buildSession({
        status: "idle",
        projectId: WEBSHOP.id,
        mcpServers: buildSessionServers([S_NOTION]),
      }),
      [],
      {
        ...buildMcpServerRoutes(),
        "GET /api/v1/projects": () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", "The projects could not be read.") }
            : { body: { items: [listed] } },
      },
    );
    const submenu = await openServersSubmenu(user);
    await within(submenu).findByRole("button", { name: "Back to webshop's list" });

    failing = true;
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.projects() }));

    await within(submenu).findByText(
      "Where this list started could not be read (The projects could not be read.). Changes are for this thread only.",
    );
    expect(within(submenu).queryByRole("button", { name: /^Back to/ })).toBeNull();
    expect(
      within(submenu)
        .getByRole("switch", { name: "notion in this thread" })
        .getAttribute("aria-disabled"),
    ).not.toBe("true");
  });

  it("writes nothing when a reset pressed on an earlier render arrives after the refresh of the projects failed", async () => {
    const user = userEvent.setup();
    const listed: Project = { ...WEBSHOP, mcpServerIds: [S_SENTRY_WORK.id] };
    let failing = false;
    const { api, queryClient } = await openApp(
      buildSession({
        status: "idle",
        projectId: WEBSHOP.id,
        mcpServers: buildSessionServers([S_NOTION]),
      }),
      [],
      {
        ...buildMcpServerRoutes(),
        "GET /api/v1/projects": () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", "The projects could not be read.") }
            : { body: { items: [listed] } },
      },
    );
    const submenu = await openServersSubmenu(user);
    const earlierReset = readClickHandler(
      await within(submenu).findByRole("button", { name: "Back to webshop's list" }),
    );

    failing = true;
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.projects() }));
    await within(submenu).findByText(/Where this list started could not be read/);
    await act(async () => {
      earlierReset();
      await Promise.resolve();
    });

    expect(
      api.calls.filter(
        (call) => call.method === "PATCH" && call.path === `/api/v1/sessions/${SESSION_ID}`,
      ),
    ).toEqual([]);
  });

  it("keeps the subscription and reads nothing more from the submenu to the picker, and drops it when the picker closes", async () => {
    // The list is empty, so only the open menu or picker holds the topic: a flag that dropped
    // during the handoff would drop the subscription and make it again.
    const user = userEvent.setup();
    const { api, live, queryClient } = await openServersThread([]);
    const submenu = await openServersSubmenu(user);
    await waitFor(() => {
      expect(readServerReads(api)).toBe(2);
    });
    expect(live.countSubscriptions("mcpServer")).toBe(1);

    await user.click(within(submenu).getByRole("button", { name: /more servers?…$/ }));
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    // A read made by the handoff would be under way now, and a second subscription would be made.
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(live.topics()).toContain("mcpServer");
    expect(live.countSubscriptions("mcpServer")).toBe(1);
    expect(readServerReads(api)).toBe(2);
    await user.click(within(picker).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(live.topics()).not.toContain("mcpServer");
    });
  });

  it("leaves the switches usable when the project the thread started from cannot be read", async () => {
    const user = userEvent.setup();
    const state = {
      session: buildSession({
        status: "idle",
        projectId: WEBSHOP.id,
        mcpServers: buildSessionServers([S_NOTION]),
      }),
    };
    await openApp(state.session, [], {
      ...buildMcpServerRoutes(),
      "GET /api/v1/projects": { body: { items: [] } },
      [`GET /api/v1/projects/${WEBSHOP.id}`]: {
        status: 500,
        body: buildErrorBody("internal", "The project could not be read."),
      },
      [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: state.session }),
    });

    const submenu = await openServersSubmenu(user);

    await within(submenu).findByText(/Where this list started could not be read/);
    expect(
      within(submenu)
        .getByRole("switch", { name: "notion in this thread" })
        .getAttribute("aria-disabled"),
    ).not.toBe("true");
    expect(within(submenu).queryByRole("button", { name: /^Back to/ })).toBeNull();
  });

  it("opens the picker from 'more servers', which lists every server, and writes its choice at once", async () => {
    const user = userEvent.setup();
    const { api } = await openServersThread([S_GITHUB]);

    const submenu = await openServersSubmenu(user);
    await user.click(within(submenu).getByRole("button", { name: "1 more server…" }));

    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    // The menu closed. Figma is in the picker, which offers servers switched off in Settings too.
    expect(screen.queryByRole("dialog", { name: "Add to thread" })).toBeNull();
    await user.click(within(picker).getByRole("checkbox", { name: "figma" }));

    await waitFor(() => {
      expect(readUpdates(api)).toHaveLength(1);
    });
    expect(readUpdates(api)[0]!.body).toEqual({ mcpServerIds: [S_GITHUB.id, S_FIGMA.id] });
    await user.click(within(picker).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog", { name: "MCP servers of this thread" })).toBeNull();
  });

  it("offers the Connection's Reconnect and the settings link, and says the server stays on", async () => {
    const user = userEvent.setup();
    await openServersThread([S_LINEAR]);

    const submenu = await openServersSubmenu(user);

    expect(readPageText(submenu)).toContain("on, joins once you sign in");
    const reconnect = within(submenu).getByRole("link", { name: "Reconnect Linear · acme" });
    expect(reconnect.getAttribute("href")).toBe(
      `/connections?reconnect=${findServerConnection(S_LINEAR).id}`,
    );
    expect(
      within(submenu).getByRole("link", { name: "Open MCP settings" }).getAttribute("href"),
    ).toBe("/settings/mcp-servers");
    // The server needing sign-in still counts as the thread's.
    expect(
      within(submenu)
        .getByRole("switch", { name: "linear in this thread" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("offers 'Sign in…' for a server added by URL that needs sign-in, which opens its token dialog, and names it by its name alone", async () => {
    const user = userEvent.setup();
    await openServersThread(
      [S_DOCS_URL],
      buildMcpServerRoutes(() => [S_DOCS_URL]),
    );

    const submenu = await openServersSubmenu(user);

    // No Reconnect: a server added by URL has no Connection. Its address is its account, so it is not printed beside the name.
    expect(within(submenu).queryByRole("link", { name: /Reconnect/ })).toBeNull();
    expect(readPageText(submenu)).not.toContain("https://docs.acme.example/mcp");
    await user.click(within(submenu).getByRole("button", { name: "Sign in…" }));

    expect(await screen.findByRole("dialog", { name: "Sign in to docs" })).toBeTruthy();
    // The menu closed to make room for the dialog.
    expect(screen.queryByRole("dialog", { name: "Servers of this thread" })).toBeNull();
  });

  it("keeps the sign-in dialog of the submenu when its server is deleted, says so, and lets go of the topic once it is closed", async () => {
    const user = userEvent.setup();
    let servers: readonly McpServer[] = [S_DOCS_URL];
    // The thread's own list is empty: only the open dialog needs the servers.
    const { live } = await openServersThread(
      [],
      buildMcpServerRoutes(() => servers),
    );
    const submenu = await openServersSubmenu(user);
    await user.click(within(submenu).getByRole("button", { name: "Sign in…" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });

    servers = [];
    await pushServerChange(live, S_DOCS_URL.id);

    await within(dialog).findByText("docs was removed.");
    expect(screen.getByRole("dialog", { name: "Sign in to docs" })).toBe(dialog);
    expect(live.topics()).toContain("mcpServer");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Sign in to docs" })).toBeNull();
    await waitFor(() => {
      expect(live.topics()).not.toContain("mcpServer");
    });
  });

  it.each([
    ["deleted", (): readonly McpServer[] => [], /docs was removed\./],
    [
      "moved onto a Connection",
      (server: McpServer): readonly McpServer[] => [
        {
          ...server,
          source: {
            kind: "plugin",
            contributionId: "sentry/sentry",
            connectionId: findServerConnection(S_SENTRY_WORK).id,
          },
          status: "ready",
          statusDetail: null,
        },
      ],
      /docs is reached with a Connection now/,
    ],
  ])(
    "ends a browser sign-in that waits for the pasted address when its server is %s meanwhile",
    async (_name, change, words) => {
      const user = userEvent.setup();
      const server: McpServer = {
        ...S_DOCS_URL,
        source: {
          ...S_DOCS_URL.source,
          signIn: "none",
          signInOffered: "oauth",
        } as McpServer["source"],
      };
      let servers: readonly McpServer[] = [server];
      const { live, api } = await openServersThread([], {
        ...buildMcpServerRoutes(() => servers),
        [`GET /api/v1/mcp-servers/${server.id}`]: () => ({
          body: servers.find((each) => each.id === server.id) ?? server,
        }),
        [`POST /api/v1/mcp-servers/${server.id}/sign-in`]: () => ({
          body: {
            authorizationUrl: "https://auth.acme.example/authorize?state=abc123",
            expiresAt: "2026-11-23T10:10:00.000Z",
          },
        }),
        [`POST /api/v1/mcp-servers/${server.id}/sign-in/finish`]: () => ({ body: server }),
      });
      const submenu = await openServersSubmenu(user);
      await user.click(within(submenu).getByRole("button", { name: "Sign in…" }));
      const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });
      await user.click(within(dialog).getByRole("button", { name: "Sign in with your browser" }));
      await within(dialog).findByText("Sign in through your browser");

      servers = change(server);
      await pushServerChange(live, server.id);

      await within(dialog).findByText(words);
      expect(within(dialog).queryByText("Sign in through your browser")).toBeNull();
      expect(api.calls.filter((call) => call.path.endsWith("/sign-in/finish"))).toEqual([]);
    },
  );

  it("leads from a token dialog opened on a thread to the server when its check fails", async () => {
    const user = userEvent.setup();
    let server: McpServer = S_DOCS_URL;
    const { live } = await openServersThread([], {
      ...buildMcpServerRoutes(() => [server]),
      [`GET /api/v1/mcp-servers/${S_DOCS_URL.id}`]: () => ({ body: server }),
      [`POST /api/v1/mcp-servers/${S_DOCS_URL.id}/token`]: () => {
        server = { ...server, status: "checking", statusDetail: null };
        return { body: server };
      },
    });
    const submenu = await openServersSubmenu(user);
    await user.click(within(submenu).getByRole("button", { name: "Sign in…" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });
    await user.type(within(dialog).getByLabelText("Token"), "abc12345-xyz");
    await user.click(within(dialog).getByRole("button", { name: "Save token" }));
    await within(dialog).findByText("Asking docs.acme.example for its tools…");

    server = { ...server, status: "unreachable", statusDetail: "connection refused" };
    await pushServerChange(live, S_DOCS_URL.id);

    await within(dialog).findByText(/docs.acme.example could not be reached\./);
    expect(within(dialog).getByRole("link", { name: "Open docs" }).getAttribute("href")).toBe(
      `/settings/mcp-servers/${S_DOCS_URL.id}`,
    );
  });
});

describe("Thread: the lines about MCP servers", () => {
  const AT = "2026-09-08T10:00:01.000Z";

  /** Builds a transcript of one turn holding a warning with `mcpServers`, and one warning about nothing else. */
  const buildWarningRows = (
    mcpServers: readonly { mcpServerId: string; reason: string }[],
  ): TranscriptRow[] =>
    buildTranscript(buildTurnStart("t1", "2026-09-08T10:00:00.000Z"), [
      {
        _tag: "runtime.warning",
        eventId: "",
        sessionId: SESSION_ID,
        at: AT,
        turnId: "t1",
        message: "MCP servers were left out.",
        mcpServers,
      } as TurnEvent,
      {
        _tag: "runtime.warning",
        eventId: "",
        sessionId: SESSION_ID,
        at: AT,
        turnId: "t1",
        message: "Retrying the request.",
      },
    ]);

  const openWarning = (
    mcpServers: readonly { mcpServerId: string; reason: string }[],
    servers: readonly (typeof MCP_SERVERS)[number][] = MCP_SERVERS,
  ) =>
    openApp(buildSession({ status: "idle" }), buildWarningRows(mcpServers), {
      ...buildMcpServerRoutes(() => servers),
    });

  /** Returns the line that holds `text`: the flex row with the mark, the words and the buttons. */
  const findLine = async (text: string): Promise<HTMLElement> =>
    (await screen.findByText(text)).closest<HTMLElement>("div.items-start")!;

  it("ends a line about a server that needs sign-in with the Connection's Reconnect, and draws it in the failure colours", async () => {
    await openWarning([{ mcpServerId: S_LINEAR.id, reason: "needs-sign-in" }]);

    // The button comes with the servers, and the line is drawn again around it.
    const reconnect = await screen.findByRole("link", { name: "Reconnect Linear · acme" });
    expect(reconnect.getAttribute("href")).toBe(
      `/connections?reconnect=${findServerConnection(S_LINEAR).id}`,
    );
    // A line the user must act on is drawn in the failure colours, and a screen
    // reader still hears a warning, as for a line with nothing to do.
    const line = await findLine("MCP servers were left out.");
    expect(line.className).toContain("text-fail");
    expect(within(line).getByText("Warning:")).toBeDefined();
    expect(within(line).queryByText("Error:")).toBeNull();
    const quiet = await findLine("Retrying the request.");
    expect(quiet.className).toContain("text-muted");
    expect(within(quiet).getByText("Warning:")).toBeDefined();
  });

  it("opens the token dialog from the 'Sign in…' of a server added by URL, and saves the token", async () => {
    const user = userEvent.setup();
    let server = S_DOCS_URL;
    const { api } = await openApp(
      buildSession({ status: "idle" }),
      buildWarningRows([{ mcpServerId: S_DOCS_URL.id, reason: "needs-sign-in" }]),
      {
        ...buildMcpServerRoutes(() => [server]),
        [`GET /api/v1/mcp-servers/${S_DOCS_URL.id}`]: () => ({ body: server }),
        [`POST /api/v1/mcp-servers/${S_DOCS_URL.id}/token`]: () => {
          server = { ...server, status: "checking", statusDetail: null };
          return { body: server };
        },
      },
    );

    // A server with no Connection has no Reconnect: its button opens the dialog.
    const signIn = await screen.findByRole("button", { name: "Sign in…: docs" });
    const line = await findLine("MCP servers were left out.");
    expect(within(line).queryByRole("link")).toBeNull();
    expect(line.className).toContain("text-fail");
    await user.click(signIn);

    const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });
    expect(readPageText(dialog)).toContain("The server refused its token. Paste a new one.");
    await user.type(within(dialog).getByLabelText("Token"), "abc12345-xyz");
    await user.click(within(dialog).getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expect(
        api.calls.filter((call) => call.method === "POST" && call.path.endsWith("/token")),
      ).toHaveLength(1);
    });
    expect(api.calls.find((call) => call.path.endsWith("/token"))!.body).toEqual({
      token: "abc12345-xyz",
    });
    await within(dialog).findByText("Asking docs.acme.example for its tools…");
    // Closing leaves the thread as it was.
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Sign in to docs" })).toBeNull();
    expect(readPageText()).not.toContain("abc12345-xyz");
  });

  it("keeps the token dialog of a warning line when a live change takes its button away, and says where the server went", async () => {
    const user = userEvent.setup();
    let server: McpServer = S_DOCS_URL;
    const { live } = await openApp(
      buildSession({ status: "idle" }),
      buildWarningRows([{ mcpServerId: S_DOCS_URL.id, reason: "needs-sign-in" }]),
      {
        ...buildMcpServerRoutes(() => [server]),
        [`GET /api/v1/mcp-servers/${S_DOCS_URL.id}`]: () => ({ body: server }),
      },
    );
    await user.click(await screen.findByRole("button", { name: "Sign in…: docs" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });

    // Another client moves the server onto Sentry's Connection: a Connection signs it in now, so the line has no button for it.
    server = {
      ...server,
      source: {
        kind: "plugin",
        contributionId: "sentry/sentry",
        connectionId: findServerConnection(S_SENTRY_WORK).id,
      },
      status: "ready",
      statusDetail: null,
    };
    await pushServerChange(live, S_DOCS_URL.id);

    await within(dialog).findByText(/docs is reached with a Connection now/);
    // The button went, and the dialog it opened is still the one on the page.
    expect(await screen.findByRole("link", { name: "Reconnect Sentry · work" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in…: docs" })).toBeNull();
    expect(dialog.isConnected).toBe(true);
    expect(within(dialog).getByRole("link", { name: "Open docs" }).getAttribute("href")).toBe(
      `/settings/mcp-servers/${S_DOCS_URL.id}`,
    );
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(dialog.isConnected).toBe(false);
  });

  it("gives each server it names its own button, 'Open server' for an unreachable one, and none for a reason without a fix", async () => {
    await openWarning([
      { mcpServerId: S_NOTION.id, reason: "unreachable" },
      { mcpServerId: S_GITHUB.id, reason: "error" },
      { mcpServerId: S_GRAFANA.id, reason: "runner-too-old" },
    ]);

    await screen.findAllByRole("link", { name: /^Open server/ });
    const line = await findLine("MCP servers were left out.");
    const open = within(line).getAllByRole("link");
    expect(open.map((link) => link.getAttribute("href"))).toEqual([
      `/settings/mcp-servers/${S_NOTION.id}`,
      `/settings/mcp-servers/${S_GITHUB.id}`,
    ]);
    expect(open.map((link) => link.textContent)).toEqual(["Open server", "Open server"]);
    // Two buttons with one label say which server each opens.
    expect(open.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Open server: notion",
      "Open server: github",
    ]);
  });

  it("draws a line with no fix as the quiet warning, with no button", async () => {
    const withServersRead = await openWarning([
      { mcpServerId: S_GRAFANA.id, reason: "harness-unsupported" },
    ]);

    const line = await findLine("MCP servers were left out.");
    // Let the servers load: a fix would show up as a button.
    await waitFor(() => {
      expect(withServersRead.api.calls.some((call) => call.path === "/api/v1/mcp-servers")).toBe(
        true,
      );
    });
    expect(within(line).getByText("Warning:")).toBeDefined();
    expect(within(line).queryByRole("link")).toBeNull();
    expect(line.className).toContain("text-muted");
  });

  it("draws no button for a server that was deleted since the line was written", async () => {
    // Linear is not on the controller's list any more.
    const deleted = await openWarning(
      [{ mcpServerId: S_LINEAR.id, reason: "needs-sign-in" }],
      MCP_SERVERS.filter((server) => server.id !== S_LINEAR.id),
    );

    const line = await findLine("MCP servers were left out.");
    await waitFor(() => {
      expect(deleted.api.calls.some((call) => call.path === "/api/v1/mcp-servers")).toBe(true);
    });
    expect(screen.queryAllByRole("link", { name: /Reconnect/ })).toEqual([]);
    expect(within(line).queryByRole("link")).toBeNull();
    expect(line.className).toContain("text-muted");
  });

  it("reads the servers and holds the topic for a thread with such a line, and for none without", async () => {
    const withLine = await openWarning([{ mcpServerId: S_LINEAR.id, reason: "needs-sign-in" }]);
    await waitFor(() => {
      expect(withLine.live.topics()).toContain("mcpServer");
    });
    expect(
      withLine.api.calls.filter((call) => call.path === "/api/v1/mcp-servers").length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("reads the servers once for a page with several such lines, and not again when the window gains focus", async () => {
    const warn = (message: string, mcpServerId: string): TurnEvent => ({
      _tag: "runtime.warning",
      eventId: "",
      sessionId: SESSION_ID,
      at: AT,
      turnId: "t1",
      message,
      mcpServers: [{ mcpServerId, reason: "needs-sign-in" }],
    });
    const { api, live } = await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(buildTurnStart("t1", "2026-09-08T10:00:00.000Z"), [
        warn("Linear was left out.", S_LINEAR.id),
        warn("Notion was left out.", S_NOTION.id),
      ]),
      buildMcpServerRoutes(),
    );

    await waitFor(() => {
      expect(live.topics()).toContain("mcpServer");
    });
    // The read, and the one more on the topic's first push: one for the page, not one for each line.
    await waitFor(() => {
      expect(api.calls.filter((call) => call.path === "/api/v1/mcp-servers")).toHaveLength(2);
    });

    // The topic keeps the servers fresh, so coming back to the window reads nothing.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(api.calls.filter((call) => call.path === "/api/v1/mcp-servers")).toHaveLength(2);
  });

  describe("while the transcript grows", () => {
    /** Pushes a warning about nothing else as a new row of the thread, and waits for it to show. */
    const pushWarning = async (
      live: LiveStub,
      position: number,
      message: string,
    ): Promise<void> => {
      await waitFor(() => {
        expect(live.topics()).toContain(buildSessionStreamTopic(SESSION_ID));
      });
      act(() => {
        live.push(buildSessionStreamTopic(SESSION_ID), {
          _tag: "delta",
          items: [
            buildTranscriptRow(position, {
              _tag: "runtime.warning",
              eventId: `e${position}`,
              sessionId: SESSION_ID,
              at: AT,
              turnId: "t1",
              message,
            }),
          ],
          cursor: String(position),
        });
      });
      await screen.findByText(message);
    };

    const countBuilds = () => ({
      described: vi.mocked(describeThreadServers).mock.calls.length,
      joined: vi.mocked(buildMcpServerViews).mock.calls.length,
    });

    it("describes the thread and joins the servers once for a line about them, not again for each row", async () => {
      const { live } = await openWarning([{ mcpServerId: S_LINEAR.id, reason: "needs-sign-in" }]);
      await screen.findByRole("link", { name: "Reconnect Linear · acme" });
      const before = countBuilds();

      await pushWarning(live, 100, "First.");
      await pushWarning(live, 101, "Second.");

      expect(countBuilds()).toEqual(before);
    });

    it("describes the thread and joins the servers once for the open submenu, not again for each row", async () => {
      const user = userEvent.setup();
      const { live } = await openApp(
        buildSession({ status: "idle", mcpServers: buildSessionServers([S_NOTION]) }),
        buildTranscript(buildTurnStart("t1", "2026-09-08T10:00:00.000Z"), []),
        buildMcpServerRoutes(),
      );
      await openServersSubmenu(user);
      const before = countBuilds();

      await pushWarning(live, 100, "First.");
      await pushWarning(live, 101, "Second.");

      expect(countBuilds()).toEqual(before);
    });
  });

  it("reads no servers for a thread whose only warning is about something else", async () => {
    const { api, live } = await openApp(
      buildSession({ status: "idle" }),
      buildTranscript(buildTurnStart("t1", "2026-09-08T10:00:00.000Z"), [
        {
          _tag: "runtime.warning",
          eventId: "",
          sessionId: SESSION_ID,
          at: AT,
          turnId: "t1",
          message: "Retrying the request.",
        },
      ]),
      buildMcpServerRoutes(),
    );

    await screen.findByText("Retrying the request.");
    expect(api.calls.filter((call) => call.path === "/api/v1/mcp-servers")).toHaveLength(0);
    expect(live.topics()).not.toContain("mcpServer");
  });
});
