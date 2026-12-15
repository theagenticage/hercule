/**
 * Tests the Review Comment operations and the steps `session.input` takes
 * with them, against a real database:
 *
 * - who may create, change and delete a comment, and the state it starts in;
 * - where a comment may point, and the one active comment per outside
 *   review thread;
 * - which comments a message may carry, and the review block it gets;
 * - what a cancelled input gives back (`SessionInputObserverLayer`);
 * - that a session's comments are listed through an index.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  createInvalidStateError,
  splitPromptContext,
  type ReviewComment,
  type ReviewCommentAnchor,
  type ReviewCommentCreateInput,
  type ReviewCommentIncludeResult,
} from "@hercule/contract";
import type { ChangeComment } from "@hercule/plugin-host";
import { CurrentActor, type Actor } from "../actor";
import { AfterCommit, mintUuid, uuidFromString, uuidToString, withTransaction } from "../db";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { ExternalEntityService } from "../external-entities";
import { SessionInputObserver, sessionRepository } from "../sessions";
import {
  ReviewCommentService,
  ReviewCommentServiceLayer,
  SessionInputObserverLayer,
} from "./index";

type Deps = ReviewCommentService | SessionInputObserver | SqlClient.SqlClient;

/**
 * What the fake External Entity service does when asked to post a comment at
 * the source: the calls it got, and its answer. A test replaces `publish`.
 */
const source = {
  calls: [] as Array<{ userId: string; entityId: string; comment: ChangeComment }>,
  publish: (): Effect.Effect<{ readonly url: string }, unknown> =>
    Effect.succeed({ url: POSTED_URL }),
};

beforeEach(() => {
  source.calls = [];
  source.publish = () => Effect.succeed({ url: POSTED_URL });
});

const fakeEntities = Layer.succeed(ExternalEntityService)({
  publishReviewComment: (userId: string, entityId: string, comment: ChangeComment) =>
    Effect.suspend(() => {
      source.calls.push({ userId, entityId, comment });
      return source.publish();
    }),
} as unknown as ExternalEntityService["Service"]);

const layer = Layer.mergeAll(ReviewCommentServiceLayer, SessionInputObserverLayer).pipe(
  Layer.provideMerge(fakeEntities),
  Layer.provideMerge(AuditLogLayer),
  Layer.provideMerge(TestDatabase),
);

const POSTED_URL = "https://github.com/northwind/web/pull/6244#discussion_r77";
const COMMIT = "c".repeat(40);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/** Builds a session actor holding `grants`. */
const buildSessionActor = (
  sessionId: string,
  grants: ReadonlyArray<"review.read" | "review.write" | "session.read"> = [
    "review.read",
    "review.write",
    "session.read",
  ],
): Actor => ({
  _tag: "session",
  sessionId,
  profileId: "0199e0e7-0003-7000-8000-000000000000",
  grants,
  profileGrants: grants,
  assistantId: null,
  agentId: null,
});

const REVIEWER = buildSessionActor("0199e0e7-0002-7000-8000-000000000001");
const OTHER_REVIEWER = buildSessionActor("0199e0e7-0002-7000-8000-000000000002");
const PULL_REQUEST_REF = "github:pull-request:northwind/web#6244";
const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";
const NOW = "2026-12-03T10:00:00.000Z";

/** What the arranged database holds: a session in a workspace with one checkout, and a pull request. */
interface Arranged {
  readonly sessionId: string;
  /** A session with no workspace. */
  readonly loneSessionId: string;
  readonly checkoutId: string;
  /** A checkout of another workspace. */
  readonly foreignCheckoutId: string;
  readonly entityId: string;
}

/** Writes a runner, two workspaces with one checkout each, two sessions and a pull request. */
const arrange = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ids = {
    runner: mintUuid(),
    resource: mintUuid(),
    workspace: mintUuid(),
    foreignWorkspace: mintUuid(),
    checkout: mintUuid(),
    foreignCheckout: mintUuid(),
    session: mintUuid(),
    loneSession: mintUuid(),
    entity: mintUuid(),
  };
  yield* withTransaction(
    sql,
    Effect.gen(function* () {
      yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels, credential_hash, created_at, updated_at)
        VALUES (${ids.runner}, 'laptop', 'online', 'active', 0, '{}', 'hash', ${NOW}, ${NOW})`;
      yield* sql`INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include, created_at, updated_at)
        VALUES (${ids.resource}, 'repo', 'https://github.com/northwind/web', 'github.com/northwind/web', 1, ${NOW}, ${NOW})`;
      for (const [workspace, checkout] of [
        [ids.workspace, ids.checkout],
        [ids.foreignWorkspace, ids.foreignCheckout],
      ] as const) {
        yield* sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at, provisioned_at)
          VALUES (${workspace}, ${ids.runner}, 'ephemeral', 'ready', ${NOW}, ${NOW})`;
        yield* sql`INSERT INTO checkouts (id, workspace_id, resource_id, form, branch, position, created_at)
          VALUES (${checkout}, ${workspace}, ${ids.resource}, 'worktree', 'main', 0, ${NOW})`;
      }
      const sessions = yield* sessionRepository;
      for (const [session, workspace] of [
        [ids.session, ids.workspace],
        [ids.loneSession, null],
      ] as const) {
        yield* sessions.insert({
          id: uuidToString(session),
          title: "A thread",
          role: undefined,
          permissionProfileId: uuidToString(mintUuid()),
          agentId: undefined,
          conversationId: undefined,
          step: undefined,
          providerAccountId: uuidToString(mintUuid()),
          harnessId: "test/test",
          runnerId: uuidToString(ids.runner),
          requestedAccessMode: "approval-required",
          accessMode: "approval-required",
          workspaceId: workspace === null ? null : uuidToString(workspace),
          projectId: undefined,
          taskId: undefined,
          checkoutBranch: undefined,
          githubConnectionId: undefined,
          spec: "{}",
          modelSelection: { model: "clever", options: {} },
          parentSessionId: undefined,
          createdBy: "user",
          seenThroughAt: undefined,
          at: NOW,
        });
      }
      yield* sql`INSERT INTO external_entities (id, ref, kind, noun, pace, completeness, title,
          first_observed_at, updated_at)
        VALUES (${ids.entity}, ${PULL_REQUEST_REF}, 'github/pull-request', 'Pull request', 'fast',
          'full', 'Add delivery cost', ${NOW}, ${NOW})`;
    }),
  );
  return {
    sessionId: uuidToString(ids.session),
    loneSessionId: uuidToString(ids.loneSession),
    checkoutId: uuidToString(ids.checkout),
    foreignCheckoutId: uuidToString(ids.foreignCheckout),
    entityId: uuidToString(ids.entity),
  } satisfies Arranged;
});

/**
 * Runs `test` on a fresh, arranged database, and returns its result with the
 * sessions the committed transactions announced on the `reviewComment` topic,
 * and how many commits announced any (`commits`). `test` reads both as they grow.
 */
const runTest = <A, E>(
  test: (
    arranged: Arranged,
    seen: { readonly announced: ReadonlyArray<string>; readonly commits: { count: number } },
  ) => Effect.Effect<A, E, Deps>,
) => {
  const announced: Array<string> = [];
  /** How many commits announced anything on the `reviewComment` topic. */
  const commits = { count: 0 };
  return Effect.runPromise(
    Effect.gen(function* () {
      const arranged = yield* arrange;
      return { result: yield* test(arranged, { announced, commits }), announced, commits };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layer,
          Layer.succeed(AfterCommit)({
            publish: (changes) =>
              Effect.sync(() => {
                if (
                  changes.some(
                    (change) => change._tag === "record" && change.topic === "reviewComment",
                  )
                )
                  commits.count += 1;
                for (const change of changes) {
                  if (change._tag === "record" && change.topic === "reviewComment")
                    announced.push(change.id);
                }
              }),
          }),
        ),
      ),
      Effect.orDie,
    ),
  );
};

/** Runs `effect` as `actor`. */
const as = <A, E, R>(actor: Actor, effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, CurrentActor, actor);

/** Returns the error `effect` fails with, run as `actor`. */
const failureAs = <A, E, R>(actor: Actor, effect: Effect.Effect<A, E, R>) =>
  readRefusal(as(actor, effect));

/** What these tests read of an API error: its code, message and details. */
interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

/** Returns the API error `effect` fails with. A failure that is no API error fails the test. */
const readRefusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.flip(effect), (failure) => {
    const refusal = (failure as { readonly error?: Refusal }).error;
    return refusal === undefined ? Effect.die(failure) : Effect.succeed(refusal);
  });

const service = ReviewCommentService;

/** Builds an anchor on lines 10 to 12 of `src/cart.ts` in the checkout. */
const onCheckout = (checkoutId: string): ReviewCommentAnchor => ({
  kind: "workspaceDiff",
  checkoutId,
  path: "src/cart.ts",
  side: "new",
  startLine: 10,
  endLine: 12,
  excerpt: "const total = sum(items);",
});

/** Builds a comment that quotes thread `threadId` of the pull request. */
const quoting = (entityId: string, threadId = "thread-1"): ReviewCommentCreateInput => ({
  anchor: {
    kind: "entityDiff",
    entityId,
    path: "src/cart.ts",
    side: "new",
    startLine: 10,
    endLine: 12,
    excerpt: "const total = sum(items);",
  },
  body: "Mei: this skips the delivery cost.",
  origin: {
    entityId,
    entityRef: PULL_REQUEST_REF,
    externalThreadId: threadId,
    author: { name: "Mei" },
    url: "https://github.com/northwind/web/pull/6244#discussion_r1",
  },
});

/** Creates a comment on the checkout as `actor`. */
const createOnCheckout = (actor: Actor, arranged: Arranged, body = "Check the total.") =>
  as(
    actor,
    Effect.flatMap(service, (comments) =>
      comments.create(arranged.sessionId, { anchor: onCheckout(arranged.checkoutId), body }),
    ),
  );

/** Reads a comment's state as stored. */
const readState = (id: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly state: string; readonly sent_by: string | null }>`
        SELECT state, sent_by FROM review_comments WHERE id = ${uuidFromString(id)}`,
      (rows) => rows[0],
    ),
  );

/** Returns what an include did with one comment: its tag, the comment's id, and its state or why it was refused. */
const summarizeResult = (result: ReviewCommentIncludeResult) =>
  result._tag === "included"
    ? ["included", result.comment.id, result.comment.state]
    : ["refused", result.commentId, result.message];

describe("reviewComment.create", () => {
  it("starts the user's comment open, as a session's, stamped with the author", async () => {
    const { result, announced } = await runTest((arranged) =>
      Effect.all([createOnCheckout(USER, arranged), createOnCheckout(REVIEWER, arranged)]),
    );
    const [mine, finding] = result;
    expect(mine).toMatchObject({ state: "open", createdBy: "user" });
    expect(finding).toMatchObject({
      state: "open",
      createdBy: `session:${(REVIEWER as { sessionId: string }).sessionId}`,
    });
    expect(finding).not.toHaveProperty("sentInputId");
    expect(announced).toEqual([mine.sessionId, finding.sessionId]);
  });

  it("refuses a checkout of another workspace, and any checkout for a session with none", async () => {
    const { result } = await runTest((arranged) =>
      Effect.flatMap(service, (comments) =>
        Effect.all([
          failureAs(
            USER,
            comments.create(arranged.sessionId, {
              anchor: onCheckout(arranged.foreignCheckoutId),
              body: "x",
            }),
          ),
          failureAs(
            USER,
            comments.create(arranged.loneSessionId, {
              anchor: onCheckout(arranged.checkoutId),
              body: "x",
            }),
          ),
        ]),
      ),
    );
    for (const error of result) {
      expect(error).toMatchObject({
        code: "validation",
        details: { issues: [{ path: ["anchor", "checkoutId"] }] },
      });
    }
  });

  it("refuses an unknown session or entity", async () => {
    const { result } = await runTest((arranged) =>
      Effect.flatMap(service, (comments) =>
        Effect.all([
          failureAs(
            USER,
            comments.create(UNKNOWN_ID, { anchor: onCheckout(arranged.checkoutId), body: "x" }),
          ),
          failureAs(USER, comments.create(arranged.sessionId, quoting(UNKNOWN_ID))),
        ]),
      ),
    );
    expect(result.map((error) => error.code)).toEqual(["not_found", "not_found"]);
  });

  it("refuses an origin from a session, and an origin whose ref is not its entity's", async () => {
    const { result } = await runTest((arranged) =>
      Effect.flatMap(service, (comments) =>
        Effect.all([
          failureAs(REVIEWER, comments.create(arranged.sessionId, quoting(arranged.entityId))),
          failureAs(
            USER,
            comments.create(arranged.sessionId, {
              ...quoting(arranged.entityId),
              origin: {
                ...quoting(arranged.entityId).origin!,
                entityRef: "github:pull-request:northwind/web#1",
              },
            }),
          ),
        ]),
      ),
    );
    expect(result[0]).toMatchObject({ code: "forbidden", details: { grant: "review.write" } });
    expect(result[1]).toMatchObject({
      code: "validation",
      details: { issues: [{ path: ["origin", "entityRef"] }] },
    });
  });

  it("returns the active comment of an outside thread when the same thread is added again", async () => {
    const { result } = await runTest((arranged) =>
      as(
        USER,
        Effect.flatMap(service, (comments) =>
          Effect.all([
            comments.create(arranged.sessionId, quoting(arranged.entityId)),
            comments.create(arranged.sessionId, quoting(arranged.entityId)),
            comments.create(arranged.sessionId, quoting(arranged.entityId, "thread-2")),
          ]),
        ),
      ),
    );
    expect(result[1]).toEqual(result[0]);
    expect(result[2].id).not.toBe(result[0].id);
  });
});

describe("reviewComment.update and delete", () => {
  it("lets only the author edit the body, and only the user include a comment", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const finding = yield* createOnCheckout(REVIEWER, arranged);
        const edited = yield* as(REVIEWER, comments.update(finding.id, { body: "Sharper." }));
        const byOther = yield* failureAs(
          OTHER_REVIEWER,
          comments.update(finding.id, { body: "Mine now." }),
        );
        const byUserBody = yield* failureAs(USER, comments.update(finding.id, { body: "Mine." }));
        const selfIncluded = yield* failureAs(
          REVIEWER,
          comments.update(finding.id, { state: "included" }),
        );
        const included = yield* as(USER, comments.update(finding.id, { state: "included" }));
        return { edited, byOther, byUserBody, selfIncluded, included };
      }),
    );
    expect(result.edited).toMatchObject({ body: "Sharper.", state: "open" });
    expect(result.byOther.code).toBe("forbidden");
    expect(result.byUserBody.code).toBe("forbidden");
    expect(result.selfIncluded.code).toBe("forbidden");
    expect(result.included.state).toBe("included");
  });

  it("lets the author or the user dismiss and open again, and refuses moves the table does not list", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const finding = yield* createOnCheckout(REVIEWER, arranged);
        const dismissed = yield* as(REVIEWER, comments.update(finding.id, { state: "dismissed" }));
        const byOther = yield* failureAs(
          OTHER_REVIEWER,
          comments.update(finding.id, { state: "open" }),
        );
        const reopened = yield* as(USER, comments.update(finding.id, { state: "open" }));
        const mine = yield* createOnCheckout(USER, arranged);
        yield* as(USER, comments.update(mine.id, { state: "included" }));
        const skipped = yield* failureAs(USER, comments.update(mine.id, { state: "dismissed" }));
        return { dismissed, byOther, reopened, skipped };
      }),
    );
    expect(result.dismissed.state).toBe("dismissed");
    expect(result.byOther.code).toBe("forbidden");
    expect(result.reopened.state).toBe("open");
    expect(result.skipped.code).toBe("invalid_state");
  });

  it("refuses to open a dismissed comment again while another quotes the same thread", async () => {
    const { result } = await runTest((arranged) =>
      as(
        USER,
        Effect.gen(function* () {
          const comments = yield* service;
          const first = yield* comments.create(arranged.sessionId, quoting(arranged.entityId));
          yield* comments.update(first.id, { state: "open" });
          yield* comments.update(first.id, { state: "dismissed" });
          yield* comments.create(arranged.sessionId, quoting(arranged.entityId));
          return yield* readRefusal(comments.update(first.id, { state: "open" }));
        }),
      ),
    );
    expect(result.code).toBe("conflict");
  });

  it("refuses an update to sent, and lets a session delete only its own comments", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const finding = yield* createOnCheckout(REVIEWER, arranged);
        const toSent = yield* failureAs(
          USER,
          comments.update(finding.id, { state: "sent" } as never),
        );
        const byOther = yield* failureAs(OTHER_REVIEWER, comments.delete(finding.id));
        yield* as(REVIEWER, comments.delete(finding.id));
        const gone = yield* failureAs(USER, comments.read(finding.id));
        return { toSent, byOther, gone };
      }),
    );
    expect(result.toSent).toMatchObject({
      code: "validation",
      details: { issues: [{ path: ["state"] }] },
    });
    expect(result.byOther.code).toBe("forbidden");
    expect(result.gone.code).toBe("not_found");
  });
});

describe("reviewComment.include", () => {
  /** Includes `commentIds` of the session `sessionId` as `actor`. */
  const include = (actor: Actor, sessionId: string, commentIds: ReadonlyArray<string>) =>
    as(
      actor,
      Effect.flatMap(service, (comments) => comments.include(sessionId, { commentIds })),
    );

  it("includes them in one commit that announces the session once, and answers one already included as it is", async () => {
    const { result, announced, commits } = await runTest((arranged, seen) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const a = yield* createOnCheckout(USER, arranged, "First.");
        const b = yield* createOnCheckout(USER, arranged, "Second.");
        const already = yield* createOnCheckout(USER, arranged, "Third.");
        const finding = yield* createOnCheckout(REVIEWER, arranged, "A finding.");
        const included = yield* as(USER, comments.update(already.id, { state: "included" }));
        const before = { commits: seen.commits.count, announced: seen.announced.length };
        const first = yield* include(USER, arranged.sessionId, [
          b.id,
          already.id,
          a.id,
          finding.id,
        ]);
        const afterFirst = { commits: seen.commits.count, announced: seen.announced.length };
        const again = yield* include(USER, arranged.sessionId, [a.id, b.id]);
        const states = yield* Effect.forEach([a, b, already, finding], ({ id }) => readState(id));
        return { a, b, included, finding, before, first, afterFirst, again, states };
      }),
    );
    const { a, b, included, finding, before, first, afterFirst, again, states } = result;
    expect(first.results.map((each) => each._tag === "included" && each.comment.id)).toEqual([
      b.id,
      included.id,
      a.id,
      finding.id,
    ]);
    expect(first.results.map((each) => each._tag === "included" && each.comment.state)).toEqual([
      "included",
      "included",
      "included",
      "included",
    ]);
    expect(first.results[1]).toEqual({ _tag: "included", comment: included });
    expect(states.map((row) => row?.state)).toEqual([
      "included",
      "included",
      "included",
      "included",
    ]);
    // One commit, one audit entry (and so one announced change) per comment it moved.
    expect(afterFirst.commits - before.commits).toBe(1);
    expect(announced.slice(before.announced, afterFirst.announced)).toEqual([
      a.sessionId,
      a.sessionId,
      a.sessionId,
    ]);
    // Nothing to move writes nothing and announces nothing.
    expect(again.results.every((each) => each._tag === "included")).toBe(true);
    expect(commits.count).toBe(afterFirst.commits);
  });

  it("refuses, each in its own result, a comment sent, dismissed, of another session or unknown, and includes the rest", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const sql = yield* SqlClient.SqlClient;
        const open = yield* createOnCheckout(USER, arranged, "Open.");
        const dismissed = yield* createOnCheckout(USER, arranged, "Dismissed.");
        yield* as(USER, comments.update(dismissed.id, { state: "dismissed" }));
        const sent = yield* createOnCheckout(USER, arranged, "Sent.");
        const context = [{ kind: "reviewComment" as const, commentId: sent.id }];
        yield* as(
          USER,
          withTransaction(
            sql,
            comments.markSent(arranged.sessionId, context, uuidToString(mintUuid())),
          ),
        );
        const elsewhere = yield* as(
          USER,
          comments.create(arranged.loneSessionId, {
            anchor: {
              kind: "entityDiff",
              entityId: arranged.entityId,
              path: "src/cart.ts",
              side: "new",
              startLine: 10,
              endLine: 12,
              excerpt: "const total = sum(items);",
            },
            body: "Another thread's.",
          }),
        );
        const answer = yield* include(USER, arranged.sessionId, [
          sent.id,
          open.id,
          dismissed.id,
          elsewhere.id,
          UNKNOWN_ID,
        ]);
        const states = yield* Effect.forEach([sent, dismissed, elsewhere], ({ id }) =>
          readState(id),
        );
        return { open, sent, dismissed, elsewhere, answer, states };
      }),
    );
    const { open, sent, dismissed, elsewhere, answer, states } = result;
    const elsewhereMessage =
      "There is no such Review Comment in this session. Read the session's comments again.";
    expect(answer.results.map(summarizeResult)).toEqual([
      [
        "refused",
        sent.id,
        "This Review Comment was sent: it belongs to the message that carried it and cannot be changed or deleted.",
      ],
      ["included", open.id, "included"],
      ["refused", dismissed.id, "A Review Comment cannot move from dismissed to included."],
      ["refused", elsewhere.id, elsewhereMessage],
      ["refused", UNKNOWN_ID, elsewhereMessage],
    ]);
    expect(states.map((row) => row?.state)).toEqual(["sent", "dismissed", "open"]);
  });

  it("is forbidden for a session, not found for an unknown session, and refuses a repeated id", async () => {
    const { result, commits } = await runTest((arranged, seen) =>
      Effect.gen(function* () {
        const finding = yield* createOnCheckout(REVIEWER, arranged);
        const before = seen.commits.count;
        return {
          before,
          bySession: yield* readRefusal(include(REVIEWER, arranged.sessionId, [finding.id])),
          unknownSession: yield* readRefusal(include(USER, UNKNOWN_ID, [finding.id])),
          repeated: yield* readRefusal(include(USER, arranged.sessionId, [finding.id, finding.id])),
          state: yield* readState(finding.id),
        };
      }),
    );
    expect(result.bySession.code).toBe("forbidden");
    expect(result.unknownSession.code).toBe("not_found");
    expect(result.repeated.code).toBe("validation");
    expect(result.state?.state).toBe("open");
    expect(commits.count).toBe(result.before);
  });
});

describe("reviewComment.publish", () => {
  /** Builds the comment on lines 10 to 12 of the pull request's diff, with a commit unless told otherwise. */
  const onEntity = (entityId: string, commit: string | null = COMMIT) => ({
    anchor: {
      kind: "entityDiff" as const,
      entityId,
      ...(commit === null ? {} : { commit }),
      path: "src/cart.ts",
      side: "new" as const,
      startLine: 10,
      endLine: 12,
      excerpt: "const total = sum(items);",
    },
    body: "Round this.",
  });

  /** Creates a comment on the pull request's diff as `actor`. */
  const createOnEntity = (actor: Actor, arranged: Arranged, commit: string | null = COMMIT) =>
    as(
      actor,
      Effect.flatMap(service, (comments) =>
        comments.create(arranged.sessionId, onEntity(arranged.entityId, commit)),
      ),
    );

  it("posts the user's comment, keeps it, writes its receipt and stamps the user", async () => {
    const { result, announced } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const sql = yield* SqlClient.SqlClient;
        const comment = yield* createOnEntity(USER, arranged);
        const published = yield* as(USER, comments.publish(comment.id));
        const read = yield* as(USER, comments.read(comment.id));
        const audit = yield* sql<{ readonly actor: string; readonly payload: string }>`
          SELECT actor, payload FROM events WHERE kind = 'reviewComment.updated'`;
        return { arranged, comment, published, read, audit };
      }),
    );
    expect(result.published).toMatchObject({
      id: result.comment.id,
      state: "open",
      anchor: { commit: COMMIT },
      publication: { url: POSTED_URL },
    });
    expect(result.read).toEqual(result.published);
    expect(source.calls).toEqual([
      {
        userId: USER.userId,
        entityId: result.arranged.entityId,
        comment: {
          commit: COMMIT,
          path: "src/cart.ts",
          side: "new",
          startLine: 10,
          endLine: 12,
          body: "Round this.",
        },
      },
    ]);
    expect(result.audit.map(({ actor }) => actor)).toEqual(["user"]);
    expect(announced).toContain(result.arranged.sessionId);
  });

  it("is forbidden for a session, and posts nothing", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const comment = yield* createOnEntity(USER, arranged);
        return yield* failureAs(REVIEWER, comments.publish(comment.id));
      }),
    );
    expect(result.code).toBe("forbidden");
    expect(source.calls).toEqual([]);
  });

  it("refuses, saying what to do, a comment that cannot be posted, and posts nothing", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const refusals: Record<string, string> = {};
        const refuse = (name: string, id: string) =>
          Effect.map(failureAs(USER, comments.publish(id)), ({ code, message }) => {
            refusals[name] = `${code}: ${message}`;
          });
        yield* refuse("session's finding", (yield* createOnEntity(REVIEWER, arranged)).id);
        const quoting_ = yield* as(
          USER,
          comments.create(arranged.sessionId, { ...quoting(arranged.entityId) }),
        );
        yield* refuse("quotes a thread", quoting_.id);
        const dismissed = yield* createOnEntity(USER, arranged);
        yield* as(USER, comments.update(dismissed.id, { state: "open" }));
        yield* as(USER, comments.update(dismissed.id, { state: "dismissed" }));
        yield* refuse("dismissed", dismissed.id);
        const onCheckout_ = yield* createOnCheckout(USER, arranged);
        yield* refuse("on a checkout", onCheckout_.id);
        yield* refuse("without a commit", (yield* createOnEntity(USER, arranged, null)).id);
        const posted = yield* createOnEntity(USER, arranged);
        yield* as(USER, comments.publish(posted.id));
        yield* refuse("posted already", posted.id);
        return refusals;
      }),
    );
    expect(Object.keys(result)).toHaveLength(6);
    for (const refusal of Object.values(result)) expect(refusal).toMatch(/^invalid_state: /);
    expect(result["session's finding"]).toContain("Write it again as your own comment");
    expect(result["without a commit"]).toContain("Write it again on the pull request's diff");
    expect(result["on a checkout"]).toContain("Write it again on the pull request's diff");
    expect(result.dismissed).toContain("Open it again first");
    // Only the one comment that could be posted reached the source.
    expect(source.calls).toHaveLength(1);
  });

  it("answers conflict, for publish, update and delete, while a post is in flight, and lets them through after", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const comment = yield* createOnEntity(USER, arranged);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        source.publish = () =>
          Effect.andThen(
            Deferred.succeed(started, undefined),
            Effect.as(Deferred.await(release), { url: POSTED_URL }),
          );
        const posting = yield* Effect.forkChild(as(USER, comments.publish(comment.id)));
        yield* Deferred.await(started);
        const during = {
          publish: yield* failureAs(USER, comments.publish(comment.id)),
          update: yield* failureAs(USER, comments.update(comment.id, { body: "Changed." })),
          delete: yield* failureAs(USER, comments.delete(comment.id)),
          include: yield* as(
            USER,
            comments.include(arranged.sessionId, { commentIds: [comment.id] }),
          ),
          sent: yield* failureAs(
            USER,
            Effect.flatMap(SqlClient.SqlClient, (sql) =>
              withTransaction(
                sql,
                comments.renderForInput(
                  arranged.sessionId,
                  [{ kind: "reviewComment", commentId: comment.id }],
                  "Words.",
                ),
              ),
            ),
          ),
        };
        yield* Deferred.succeed(release, undefined);
        const published = yield* Fiber.join(posting);
        const after = yield* as(USER, comments.update(published.id, { state: "open" }));
        return { id: comment.id, during, after };
      }),
    );
    expect(result.during.publish.code).toBe("conflict");
    expect(result.during.update.code).toBe("conflict");
    expect(result.during.delete.code).toBe("conflict");
    expect(result.during.include.results.map(summarizeResult)).toEqual([
      [
        "refused",
        result.id,
        "This Review Comment is being posted to GitHub right now. Wait for that to end, then try again.",
      ],
    ]);
    expect(result.during.sent.message).toContain("being posted");
    expect(result.after.state).toBe("open");
    expect(source.calls).toHaveLength(1);
  });

  it("frees the comment when the source refuses, so it can be posted again", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const comment = yield* createOnEntity(USER, arranged);
        source.publish = () =>
          Effect.fail(createInvalidStateError("Could not post as @a-reviewer: no such line."));
        const refused = yield* failureAs(USER, comments.publish(comment.id));
        source.publish = () => Effect.succeed({ url: POSTED_URL });
        const published = yield* as(USER, comments.publish(comment.id));
        return { refused, published };
      }),
    );
    expect(result.refused.message).toContain("no such line");
    expect(result.published.publication?.url).toBe(POSTED_URL);
  });

  it("posts the body an update committed before the post", async () => {
    await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const comment = yield* createOnEntity(USER, arranged);
        yield* as(USER, comments.update(comment.id, { body: "Round it up." }));
        yield* as(USER, comments.publish(comment.id));
      }),
    );
    expect(source.calls[0]?.comment.body).toBe("Round it up.");
  });

  it("refuses a new body once the comment is on GitHub, and still moves its state", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const comment = yield* createOnEntity(USER, arranged);
        yield* as(USER, comments.publish(comment.id));
        const edit = yield* failureAs(USER, comments.update(comment.id, { body: "Changed." }));
        const moved = yield* as(USER, comments.update(comment.id, { state: "open" }));
        return { edit, moved };
      }),
    );
    expect(result.edit).toMatchObject({ code: "invalid_state" });
    expect(result.edit.message).toContain("Edit it there");
    expect(result.moved).toMatchObject({ state: "open", body: "Round this." });
  });
});

describe("the comments a message carries", () => {
  /** Renders the block for `ids` after `words`, and marks the comments sent with a new input, as `actor`. */
  const send = (
    actor: Actor,
    sessionId: string,
    ids: ReadonlyArray<string>,
    words = "Fix these.",
  ) =>
    as(
      actor,
      Effect.gen(function* () {
        const comments = yield* service;
        const sql = yield* SqlClient.SqlClient;
        const context = ids.map((commentId) => ({ kind: "reviewComment" as const, commentId }));
        const inputId = uuidToString(mintUuid());
        const block = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const rendered = yield* comments.renderForInput(sessionId, context, words);
            yield* comments.markSent(sessionId, context, inputId);
            return rendered;
          }),
        );
        return { block, inputId };
      }),
    );

  it("writes every comment into the block in the order given, and marks them sent by the caller", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const finding = yield* createOnCheckout(REVIEWER, arranged, "From the reviewer.");
        const mine = yield* createOnCheckout(USER, arranged, "From me.");
        const quoted = yield* as(
          USER,
          Effect.flatMap(service, (comments) =>
            comments.create(arranged.sessionId, quoting(arranged.entityId)),
          ),
        );
        const sent = yield* send(USER, arranged.sessionId, [mine.id, finding.id, quoted.id]);
        const read = yield* as(
          USER,
          Effect.flatMap(service, (comments) => comments.read(mine.id)),
        );
        return { sent, read, ids: [mine.id, finding.id, quoted.id] };
      }),
    );
    const comments = splitPromptContext(`Fix these.\n\n${result.sent.block}`).review?.comments;
    expect(comments?.map((comment) => comment.id)).toEqual(result.ids);
    expect(comments?.map((comment) => comment.author)).toEqual([
      "user",
      `session:${(REVIEWER as { sessionId: string }).sessionId}`,
      "Mei",
    ]);
    expect(comments?.[2]?.url).toBe("https://github.com/northwind/web/pull/6244#discussion_r1");
    expect(result.read).toMatchObject({
      state: "sent",
      sentInputId: result.sent.inputId,
      sentBy: "user",
    });
  });

  it("refuses an unknown comment, another session's comment, and one that is not open or included", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const finding = yield* createOnCheckout(REVIEWER, arranged);
        const dismissed = yield* createOnCheckout(REVIEWER, arranged);
        yield* as(REVIEWER, comments.update(dismissed.id, { state: "dismissed" }));
        const refuse = (sessionId: string, id: string) =>
          readRefusal(
            comments.renderForInput(sessionId, [{ kind: "reviewComment", commentId: id }], ""),
          );
        return yield* Effect.all([
          refuse(arranged.sessionId, UNKNOWN_ID),
          refuse(arranged.loneSessionId, finding.id),
          refuse(arranged.sessionId, dismissed.id),
        ]);
      }),
    );
    expect(result.map((error) => error.code)).toEqual([
      "not_found",
      "invalid_state",
      "invalid_state",
    ]);
    expect(result[2]?.message).toContain("dismissed");
  });

  it("lets a session send an included comment and its own open one, never the user's kept one", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const kept = yield* createOnCheckout(USER, arranged, "Kept, not chosen.");
        const included = yield* createOnCheckout(USER, arranged, "Chosen.");
        yield* as(USER, comments.update(included.id, { state: "included" }));
        const own = yield* createOnCheckout(REVIEWER, arranged, "My finding.");
        const refusal = yield* readRefusal(send(REVIEWER, arranged.sessionId, [kept.id]));
        const sentBySession = yield* send(REVIEWER, arranged.sessionId, [included.id, own.id]);
        const sentByUser = yield* send(USER, arranged.sessionId, [kept.id]);
        return { refusal, sentBySession, sentByUser, keptId: kept.id };
      }),
    );
    expect(result.refusal.code).toBe("invalid_state");
    expect(result.refusal.message).toContain(result.keptId);
    expect(result.refusal.message).toContain("not yours");
    expect(result.sentBySession.block).toContain("Chosen.");
    expect(result.sentBySession.block).toContain("My finding.");
    expect(result.sentByUser.block).toContain("Kept, not chosen.");
  });

  it("refuses words and comments together longer than a prompt, at context", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comment = yield* createOnCheckout(USER, arranged, "y".repeat(4096));
        return yield* readRefusal(send(USER, arranged.sessionId, [comment.id], "w".repeat(62_000)));
      }),
    );
    expect(result).toMatchObject({
      code: "validation",
      details: { issues: [{ path: ["context"] }] },
    });
  });
});

describe("a cancelled input's comments", () => {
  /** Tells the observer the inputs were cancelled. */
  const cancel = (inputIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const observer = yield* SessionInputObserver;
      yield* withTransaction(sql, observer.inputsCancelled(inputIds));
    });

  /** Sends `ids` as `actor` with a new input, and returns that input's id. */
  const sendAs = (actor: Actor, sessionId: string, ids: ReadonlyArray<string>) =>
    as(
      actor,
      Effect.gen(function* () {
        const comments = yield* service;
        const sql = yield* SqlClient.SqlClient;
        const context = ids.map((commentId) => ({ kind: "reviewComment" as const, commentId }));
        const inputId = uuidToString(mintUuid());
        yield* withTransaction(sql, comments.markSent(sessionId, context, inputId));
        return inputId;
      }),
    );

  it("go back by who sent them: included for the user, open for a session", async () => {
    const { result, announced } = await runTest((arranged) =>
      Effect.gen(function* () {
        const finding = yield* createOnCheckout(REVIEWER, arranged);
        const mine = yield* createOnCheckout(USER, arranged);
        const byUser = yield* sendAs(USER, arranged.sessionId, [finding.id]);
        const bySession = yield* sendAs(OTHER_REVIEWER, arranged.sessionId, [mine.id]);
        yield* cancel([byUser, bySession]);
        return {
          finding: yield* readState(finding.id),
          mine: yield* readState(mine.id),
          sessionId: arranged.sessionId,
        };
      }),
    );
    // A finding the user sent comes back to the user's composer.
    expect(result.finding).toEqual({ state: "included", sent_by: null });
    // A comment a session sent never lands in the user's composer.
    expect(result.mine).toEqual({ state: "open", sent_by: null });
    expect(announced.at(-1)).toBe(result.sessionId);
  });

  it("dismisses one that would be a second active comment for the same outside thread", async () => {
    const { result } = await runTest((arranged) =>
      as(
        USER,
        Effect.gen(function* () {
          const comments = yield* service;
          const first = yield* comments.create(arranged.sessionId, quoting(arranged.entityId));
          const inputId = yield* sendAs(USER, arranged.sessionId, [first.id]);
          const twin = yield* comments.create(arranged.sessionId, quoting(arranged.entityId));
          yield* cancel([inputId]);
          return { first: yield* readState(first.id), twin: yield* readState(twin.id) };
        }),
      ),
    );
    expect(result.first).toEqual({ state: "dismissed", sent_by: null });
    expect(result.twin).toEqual({ state: "open", sent_by: null });
  });

  it("dismisses the later of two given back in one call for the same thread", async () => {
    const { result } = await runTest((arranged) =>
      as(
        USER,
        Effect.gen(function* () {
          const comments = yield* service;
          const first = yield* comments.create(arranged.sessionId, quoting(arranged.entityId));
          const firstInput = yield* sendAs(USER, arranged.sessionId, [first.id]);
          const second = yield* comments.create(arranged.sessionId, quoting(arranged.entityId));
          const secondInput = yield* sendAs(USER, arranged.sessionId, [second.id]);
          yield* cancel([firstInput, secondInput]);
          return [yield* readState(first.id), yield* readState(second.id)];
        }),
      ),
    );
    expect(result.map((row) => row?.state)).toEqual(["included", "dismissed"]);
  });

  it("handles more inputs than one statement names, in the order given", async () => {
    // 1,201 inputs carry one comment each. The two that quote the same
    // outside thread sit in different statements, and the one whose input
    // comes first in the given order is the one that stays active.
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const inputs = Array.from({ length: 1201 }, () => uuidToString(mintUuid()));
        const comments = inputs.map(() => uuidToString(mintUuid()));
        const quotes = new Set([3, 1100]);
        yield* withTransaction(
          sql,
          Effect.forEach(
            inputs,
            (inputId, index) => sql`
              INSERT INTO review_comments
                (id, session_id, anchor_kind, entity_id, path, side, start_line, end_line,
                 excerpt, body, origin, external_thread_id, state, sent_input_id, sent_by,
                 created_at, created_by, updated_at)
              VALUES (${uuidFromString(comments[index]!)}, ${uuidFromString(arranged.sessionId)},
                      'entityDiff', ${uuidFromString(arranged.entityId)}, 'src/a.ts', 'new', 1, 1,
                      'x', 'body',
                      ${quotes.has(index) ? JSON.stringify(quoting(arranged.entityId).origin) : null},
                      ${quotes.has(index) ? "thread-1" : null}, 'sent',
                      ${uuidFromString(inputId)}, 'user', ${NOW}, 'user', ${NOW})`,
            { discard: true },
          ),
        );
        // The later input first.
        const order = [inputs[1100]!, ...inputs.filter((_, index) => index !== 1100)];
        yield* cancel(order);
        const states = yield* sql<{ readonly state: string; readonly n: number }>`
          SELECT state, COUNT(*) AS n FROM review_comments GROUP BY state ORDER BY state`;
        return {
          states,
          early: yield* readState(comments[3]!),
          late: yield* readState(comments[1100]!),
        };
      }),
    );
    expect(result.states).toEqual([
      { state: "dismissed", n: 1 },
      { state: "included", n: 1200 },
    ]);
    expect(result.late?.state).toBe("included");
    expect(result.early?.state).toBe("dismissed");
  });
});

describe("reviewComment.query", () => {
  it("lists a session's comments oldest first, filtered by state, a page at a time", async () => {
    const { result } = await runTest((arranged) =>
      Effect.gen(function* () {
        const comments = yield* service;
        const created: Array<ReviewComment> = [];
        for (const actor of [USER, REVIEWER, USER, REVIEWER]) {
          created.push(yield* createOnCheckout(actor, arranged));
        }
        yield* as(USER, comments.update(created[0]!.id, { state: "included" }));
        const first = yield* as(
          USER,
          comments.query(arranged.sessionId, { state: ["open", "included"], limit: 3 }),
        );
        const rest = yield* as(
          USER,
          comments.query(arranged.sessionId, {
            state: ["open", "included"],
            cursor: first.nextCursor!,
          }),
        );
        const open = yield* as(USER, comments.query(arranged.sessionId, { state: "open" }));
        return { created, first, rest, open };
      }),
    );
    const ids = result.created.map((comment) => comment.id);
    expect([...result.first.items, ...result.rest.items].map((comment) => comment.id)).toEqual(ids);
    expect(result.rest.nextCursor).toBeUndefined();
    expect(result.open.items.map((comment) => comment.id)).toEqual([ids[1], ids[2], ids[3]]);
  });

  it("reads one session's comments through its index", async () => {
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN SELECT id FROM review_comments
           WHERE session_id = x'00' AND state IN ('open', 'included')
             AND (created_at, id) > ('2026', x'00')
           ORDER BY created_at, id LIMIT 501`,
        );
        return rows.map((row) => row.detail);
      }).pipe(Effect.provide(TestDatabase)),
    );
    expect(plan.some((detail) => detail.includes("USING INDEX review_comments_session"))).toBe(
      true,
    );
    expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
  });
});
