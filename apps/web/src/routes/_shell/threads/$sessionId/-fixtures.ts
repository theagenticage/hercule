/**
 * The session, subagent, Request and controller fixtures that the thread's
 * integration tests share. They share one copy so that a field added to a
 * record reaches every test. Each test spreads its own overrides over these.
 */
import { buildRunner } from "@hercule/client-core/threads/testing";
import type {
  Profile,
  ProviderAccount,
  ReviewComment,
  Runner,
  Session,
  SessionRequest,
  Subagent,
} from "@hercule/contract";
import { buildCatalogFields, type Handler } from "../../../../app/testing";

export const SESSION_ID = "01a06d02-b100-7000-8000-000000000001";

/** The time zone the user's settings name, which the time separators use. */
export const ZONE = "Europe/Amsterdam";

/** An idle thread with no open Request, whose harness has reported no token usage. */
export const SESSION: Session = {
  id: SESSION_ID,
  title: "Fix the login bug",
  kind: "thread",
  role: null,
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  permissionProfileId: "01a06d02-2000-7000-8000-000000000001",
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: "01a06d02-1000-7000-8000-000000000001",
  harnessId: "claude-code/claude-code",
  runnerId: "01a06d02-3000-7000-8000-000000000001",
  workspaceId: null,
  projectId: null,
  requestedAccessMode: "approval-required",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-sonnet-5", options: {} },
  parentSessionId: null,
  openRequests: [],
  openPermissionRequests: [],
  createdAt: "2026-09-08T09:59:00.000Z",
  startedAt: "2026-09-08T09:59:01.000Z",
  exitedAt: null,
  lastActivityAt: "2026-09-08T10:01:03.000Z",
  unenforced: [],
  subagentCounts: { total: 0, running: 0 },
  mcpServers: [],
};

/** Builds `SESSION` with `over` applied. */
export const buildSession = (over: Partial<Session> = {}): Session => ({ ...SESSION, ...over });

/**
 * Builds a running subagent of `SESSION` that the session's own agent
 * started at 10:00, with `over` applied.
 */
export const buildSubagent = (over: Partial<Subagent> & { readonly id: string }): Subagent => ({
  sessionId: SESSION_ID,
  status: "running",
  toolCalls: 0,
  startedAt: "2026-09-08T10:00:00.000Z",
  ...over,
});

/**
 * Builds an open approval to run `command`. `subagentId` makes it that
 * subagent's; without it, the session's own agent asks.
 */
export const buildRequest = (
  requestId: string,
  subagentId?: string,
  command = "ls",
): SessionRequest => ({
  requestId,
  itemId: `item-${requestId}`,
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command },
  ...(subagentId === undefined ? {} : { subagentId }),
});

/**
 * The thread as the stubbed controller holds it. A test may change it, and
 * then push a live nudge, because every read answers from it at the time
 * of the read.
 */
export interface ControllerState {
  session: Session;
  subagents: readonly Subagent[];
}

/**
 * Builds the stubbed controller routes for the app and for the thread in
 * `state`, with `extra` added over them. The thread's transcript, queued
 * inputs and Review Comments are empty, and the controller has no
 * providers, runners, profiles or assistants; a test that needs any of them
 * passes them in `extra`.
 */
export const buildController = (
  state: ControllerState,
  extra: Readonly<Record<string, Handler>> = {},
): Readonly<Record<string, Handler>> => {
  const { id } = state.session;
  return {
    "GET /api/v1/setup": { body: { complete: true } },
    "GET /api/v1/settings": {
      body: {
        controller: {},
        user: { "onboarding.completedSteps": ["timezone", "assistant"], timezone: ZONE },
      },
    },
    [`GET /api/v1/sessions/${id}`]: () => ({ body: state.session }),
    [`GET /api/v1/sessions/${id}/subagents`]: () => ({ body: { items: state.subagents } }),
    [`GET /api/v1/sessions/${id}/transcript`]: { body: { items: [] } },
    [`GET /api/v1/sessions/${id}/inputs`]: { body: { items: [] } },
    // The composer's Send waits until the thread's Review Comments are read.
    [`GET /api/v1/sessions/${id}/review-comments`]: { body: { items: [] } },
    "GET /api/v1/provider-accounts": { body: [] },
    "GET /api/v1/runners": { body: { items: [] } },
    "GET /api/v1/profiles": { body: { items: [] } },
    "GET /api/v1/assistants": { body: { items: [] } },
    ...extra,
  };
};

/**
 * Fixtures for the composer: a Provider Account, a runner and a profile with
 * `SESSION`'s ids, which a started thread's read-only fields and model menu
 * read.
 */
export const buildProviderAccountSnapshot = (
  runnerId: string,
  identity: string,
  planLabel: string,
  models: ProviderAccount["snapshots"][number]["models"],
): ProviderAccount["snapshots"][number] => ({
  runnerId,
  harnessId: "claude-code/claude-code",
  probedAt: "2026-09-08T09:50:00.000Z",
  harnessVersion: "3.0.0",
  versionVerdict: "ok",
  auth: { status: "ok", identity, planLabel },
  models,
});

export const SNAPSHOTS_STARTED = [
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

export const ACCOUNT_STARTED: ProviderAccount = {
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

export const RUNNER_STARTED: Runner = {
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

export const PROFILE_STARTED: Profile = {
  id: SESSION.permissionProfileId,
  name: "unrestricted",
  grants: [],
  shipped: true,
  createdAt: "2026-09-08T09:00:00.000Z",
  updatedAt: "2026-09-08T09:00:00.000Z",
};

/** Returns the id the stubbed controller gives the `n`th Review Comment it creates, from 1. */
export const buildCreatedCommentId = (n: number): string =>
  `01a23c00-0000-7000-8000-0000000c${String(n).padStart(4, "0")}`;

/** How many created comments the stub answers updates and deletes for. */
const CREATED_COMMENT_SLOTS = 5;

/**
 * Plays the controller's Review Comments of the thread `sessionId`, which
 * hold `comments` at first: the list answers what the writes left; a create
 * stores an `open` comment of its anchor, body and origin, with
 * the id `buildCreatedCommentId` gives it, or answers the active comment
 * that already quotes the same outside thread, as the controller does; an
 * update changes a comment; an include includes the comments it names; and a
 * delete removes one. `comments` is the live
 * array, so a test can read or change what the controller holds.
 */
export const buildReviewCommentHandlers = (
  sessionId: string,
  comments: ReviewComment[],
): Readonly<Record<string, Handler>> => {
  const at = "2026-09-10T09:20:00.000Z";
  let created = 0;
  const ids = [
    ...comments.map((each) => each.id),
    ...Array.from({ length: CREATED_COMMENT_SLOTS }, (_, index) =>
      buildCreatedCommentId(index + 1),
    ),
  ];
  const path = `/api/v1/sessions/${sessionId}/review-comments`;
  return {
    [`GET ${path}`]: () => ({
      body: { items: comments.filter((each) => each.state !== "dismissed") },
    }),
    [`POST ${path}`]: (call) => {
      const payload = call.body as Pick<ReviewComment, "anchor" | "body" | "origin">;
      const threadId = payload.origin?.externalThreadId;
      const twin = comments.find(
        (each) =>
          threadId !== undefined &&
          each.origin?.entityId === payload.origin?.entityId &&
          each.origin?.externalThreadId === threadId &&
          (each.state === "open" || each.state === "included"),
      );
      if (twin !== undefined) return { body: twin };
      created += 1;
      const comment: ReviewComment = {
        id: buildCreatedCommentId(created),
        sessionId,
        anchor: payload.anchor,
        body: payload.body,
        ...(payload.origin === undefined ? {} : { origin: payload.origin }),
        state: "open",
        createdAt: at,
        createdBy: "user",
        updatedAt: at,
      };
      comments.push(comment);
      return { body: comment };
    },
    [`POST ${path}/include`]: (call) => {
      const { commentIds } = call.body as { readonly commentIds: readonly string[] };
      const results = commentIds.map((id) => {
        const index = comments.findIndex((each) => each.id === id);
        comments[index] = { ...comments[index]!, state: "included", updatedAt: at };
        return { _tag: "included", comment: comments[index] };
      });
      return { body: { results } };
    },
    ...Object.fromEntries(
      ids.flatMap((id): [string, Handler][] => [
        [
          `PATCH /api/v1/review-comments/${id}`,
          (call) => {
            const index = comments.findIndex((each) => each.id === id);
            comments[index] = { ...comments[index]!, ...(call.body as object), updatedAt: at };
            return { body: comments[index] };
          },
        ],
        [
          `DELETE /api/v1/review-comments/${id}`,
          () => {
            comments.splice(
              comments.findIndex((each) => each.id === id),
              1,
            );
            return { body: {} };
          },
        ],
      ]),
    ),
  };
};
