/**
 * Tests Review Comments in a message (spec 11, "Review Comments in a
 * message"), over HTTP against a real controller and one fake runner:
 *
 * - `session.input` with `context` stores the words apart from the comments,
 *   marks the comments `sent`, and the runner gets the words and the review
 *   block together;
 * - cancelling the input gives the comments back;
 * - `input.update` changes the words only, and gives the block a fresh
 *   boundary when the new words hold its token;
 * - a session needs `review.read` and `session.read` to send comments, or
 *   to edit or steer an input that carries them;
 * - a retry with the same `dedupKey` answers with the first input;
 * - `reviewComment.include` includes a message's worth of comments in one
 *   request, which a subscriber hears as one push.
 */
import { describe, expect, it, vi } from "vitest";
import { Effect, Fiber } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SessionInput } from "@hercule/protocol";
import {
  MAX_REVIEW_COMMENTS_PER_INPUT,
  splitPromptContext,
  type Grant,
  type LiveMessage,
  type ReviewCommentIncludeResults,
  type ReviewComment,
  type Session,
} from "@hercule/contract";
import { mintUuid, uuidToString, withTransaction } from "../../db";
import {
  collectPushes,
  del,
  expectHeld,
  fetchTicket,
  get,
  onSocket,
  post,
  send,
  waitForLiveToSettle,
} from "../../http/testing";
import {
  WAIT_DEADLINE_MS,
  listInputs,
  reportTurnCompleted,
  spawnThreadWithGrants,
  waitForFrames,
  withAgentFleet,
  type Arranged,
} from "../../sessions/testing";

vi.setConfig({ testTimeout: WAIT_DEADLINE_MS * 2 + 10_000 });

const PULL_REQUEST_REF = "github:pull-request:northwind/web#6244";
const NOW = "2026-12-03T10:00:00.000Z";

/** Writes a pull request the comments point at, and returns its id. */
const insertPullRequest = (arranged: Arranged): Promise<string> => {
  const id = mintUuid();
  const sql = arranged.harness.sql;
  return Effect.runPromise(
    withTransaction(
      sql,
      sql`INSERT INTO external_entities (id, ref, kind, noun, pace, completeness, title,
            first_observed_at, updated_at)
          VALUES (${id}, ${PULL_REQUEST_REF}, 'github/pull-request', 'Pull request', 'fast',
            'full', 'Add delivery cost', ${NOW}, ${NOW})`,
    ).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orDie,
      Effect.as(uuidToString(id)),
    ),
  );
};

/** Creates a comment on the pull request's diff for `sessionId`, as the holder of `token`. */
const createComment = async (
  arranged: Arranged,
  sessionId: string,
  entityId: string,
  body: string,
  token = arranged.token,
): Promise<ReviewComment> => {
  const response = await post(
    arranged.harness.base,
    `/api/v1/sessions/${sessionId}/review-comments`,
    {
      anchor: {
        kind: "entityDiff",
        entityId,
        path: "src/cart.ts",
        side: "new",
        startLine: 10,
        endLine: 11,
        excerpt: "const total = sum(items);\nreturn total;",
      },
      body,
    },
    token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ReviewComment;
};

const readComment = async (arranged: Arranged, id: string): Promise<ReviewComment> => {
  const response = await get(
    arranged.harness.base,
    `/api/v1/review-comments/${id}`,
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ReviewComment;
};

/** Sends an input that waits behind the session's running turn, carrying `commentIds`. */
const sendWithComments = (
  arranged: Arranged,
  sessionId: string,
  text: string,
  commentIds: ReadonlyArray<string>,
  token = arranged.token,
  fields: Record<string, unknown> = {},
): Promise<Response> =>
  post(
    arranged.harness.base,
    `/api/v1/sessions/${sessionId}/input`,
    {
      text,
      steer: false,
      context: commentIds.map((commentId) => ({ kind: "reviewComment", commentId })),
      ...fields,
    },
    token,
  );

const sendWithCommentsOrFail = async (
  ...args: Parameters<typeof sendWithComments>
): Promise<{ readonly inputId: string; readonly result: string }> => {
  const response = await sendWithComments(...args);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { inputId: string; result: string };
};

/** Spawns a Thread that is busy with its prompt's turn, which ends at sequence number 2. */
const spawnBusyThread = async (
  arranged: Arranged,
  grants: ReadonlyArray<Grant> = [],
): Promise<{ readonly session: Session; readonly token: string }> =>
  spawnThreadWithGrants(arranged, `thread-${crypto.randomUUID()}`, grants);

/** The grants a session needs to send another session's comments to it. */
const REVIEW_SENDER: ReadonlyArray<Grant> = ["session.steer", "session.read", "review.read"];

describe("session.input with Review Comments", () => {
  it("stores the words apart, marks the comments sent, and sends the words and the block together", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session } = await spawnBusyThread(arranged);
      const first = await createComment(arranged, session.id, entityId, "Add the delivery cost.");
      const second = await createComment(arranged, session.id, entityId, "And a test.");

      const sent = await sendWithCommentsOrFail(arranged, session.id, "Fix these.", [
        second.id,
        first.id,
      ]);

      const input = (await listInputs(arranged, session.id)).find((one) => one.id === sent.inputId);
      expect(input).toMatchObject({
        text: "Fix these.",
        context: [
          { kind: "reviewComment", commentId: second.id },
          { kind: "reviewComment", commentId: first.id },
        ],
      });
      expect(await readComment(arranged, first.id)).toMatchObject({
        state: "sent",
        sentInputId: sent.inputId,
        sentBy: "user",
      });

      reportTurnCompleted(arranged, session.id, 2);
      const [frame] = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      const split = splitPromptContext(frame!.input.text);
      expect(split.words).toBe("Fix these.");
      expect(split.review?.comments.map((comment) => comment.id)).toEqual([second.id, first.id]);
      expect(split.review?.comments[0]?.body).toBe("And a test.");
    });
  });

  it("takes blank words with comments, and refuses a comment that is no longer open or included", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session } = await spawnBusyThread(arranged);
      const comment = await createComment(arranged, session.id, entityId, "Rename it.");

      await sendWithCommentsOrFail(arranged, session.id, "", [comment.id]);
      const again = await sendWithComments(arranged, session.id, "", [comment.id]);

      expect(again.status).toBe(409);
      expect(((await again.json()) as { error: { message: string } }).error.message).toContain(
        "sent",
      );
    });
  });

  it("answers a retry with the first input, although its comments are sent by then", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session } = await spawnBusyThread(arranged);
      const comment = await createComment(arranged, session.id, entityId, "Rename it.");
      const fields = { dedupKey: "review-1" };

      const first = await sendWithCommentsOrFail(
        arranged,
        session.id,
        "",
        [comment.id],
        arranged.token,
        fields,
      );
      const repeat = await sendWithCommentsOrFail(
        arranged,
        session.id,
        "",
        [comment.id],
        arranged.token,
        fields,
      );

      expect(repeat).toEqual(first);
    });
  });

  it("gives the comments back when the input is cancelled: to included, as the user sent it", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session } = await spawnBusyThread(arranged);
      const comment = await createComment(arranged, session.id, entityId, "Rename it.");
      const sent = await sendWithCommentsOrFail(arranged, session.id, "Fix it.", [comment.id]);

      const cancelled = await del(
        arranged.harness.base,
        `/api/v1/sessions/${session.id}/inputs/${sent.inputId}`,
        arranged.token,
      );

      expect(cancelled.status, await cancelled.clone().text()).toBe(200);
      const back = await readComment(arranged, comment.id);
      expect(back.state).toBe("included");
      expect(back).not.toHaveProperty("sentInputId");
      expect(back).not.toHaveProperty("sentBy");
    });
  });

  it("edits only the words, and gives the block a fresh boundary when the new words hold its token", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session } = await spawnBusyThread(arranged);
      const comment = await createComment(arranged, session.id, entityId, "Rename it.");
      const sent = await sendWithCommentsOrFail(arranged, session.id, "Fix it.", [comment.id]);
      const [stored] = await Effect.runPromise(
        arranged.harness.sql<{ readonly rendered_context: string }>`
          SELECT rendered_context FROM session_inputs WHERE id = unhex(${sent.inputId.replaceAll("-", "")})`,
      );
      const token = /boundary=([0-9a-f]{8})/.exec(stored!.rendered_context)![1]!;

      const updated = await send(
        "PATCH",
        arranged.harness.base,
        `/api/v1/sessions/${session.id}/inputs/${sent.inputId}`,
        { body: { text: `Watch for ${token}.` }, token: arranged.token },
      );
      expect(updated.status, await updated.clone().text()).toBe(200);
      expect(await updated.json()).toMatchObject({
        text: `Watch for ${token}.`,
        context: [{ kind: "reviewComment", commentId: comment.id }],
      });

      reportTurnCompleted(arranged, session.id, 2);
      const [frame] = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      const split = splitPromptContext(frame!.input.text);
      expect(split.words).toBe(`Watch for ${token}.`);
      expect(split.review?.comments.map((one) => one.id)).toEqual([comment.id]);
      expect(split.review?.text).not.toContain(token);
      expect((await readComment(arranged, comment.id)).sentBy).toBe("user");
    });
  });
});

describe("a session that sends Review Comments", () => {
  it("needs review.read and session.read as well as session.steer, and is named as the sender", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session: target } = await spawnBusyThread(arranged);
      const comment = await createComment(arranged, target.id, entityId, "Rename it.");
      const { token: steerOnly } = await spawnBusyThread(arranged, ["session.steer"]);
      const { session: sender, token } = await spawnBusyThread(arranged, REVIEW_SENDER);

      const refused = await sendWithComments(arranged, target.id, "", [comment.id], steerOnly);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { details: { grant: "review.read" } } });

      // The user's comment is kept open until the user adds it; only then may a session send it.
      const kept = await sendWithComments(arranged, target.id, "", [comment.id], token);
      expect(kept.status).toBe(409);
      const included = await send(
        "PATCH",
        arranged.harness.base,
        `/api/v1/review-comments/${comment.id}`,
        { body: { state: "included" }, token: arranged.token },
      );
      expect(included.status, await included.clone().text()).toBe(200);

      const sent = await sendWithCommentsOrFail(arranged, target.id, "", [comment.id], token);
      expect((await readComment(arranged, comment.id)).sentBy).toBe(`session:${sender.id}`);

      // The comment goes back open, not to the user's composer.
      await del(
        arranged.harness.base,
        `/api/v1/sessions/${target.id}/inputs/${sent.inputId}`,
        arranged.token,
      );
      expect((await readComment(arranged, comment.id)).state).toBe("open");
    });
  });

  it("needs them to edit or steer an input that carries comments", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session: target } = await spawnBusyThread(arranged);
      const comment = await createComment(arranged, target.id, entityId, "Rename it.");
      const sent = await sendWithCommentsOrFail(arranged, target.id, "Fix it.", [comment.id]);
      const { token: steerOnly } = await spawnBusyThread(arranged, ["session.steer"]);
      const path = `/api/v1/sessions/${target.id}/inputs/${sent.inputId}`;

      const edited = await send("PATCH", arranged.harness.base, path, {
        body: { text: "x" },
        token: steerOnly,
      });
      const steered = await send("POST", arranged.harness.base, `${path}/steer`, {
        token: steerOnly,
      });

      for (const response of [edited, steered]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          error: { details: { grant: "review.read" } },
        });
      }
    });
  });
});

describe("reviewComment.include over HTTP", () => {
  it("includes a message's worth of comments in one request, heard as one push, and the message carries them all", async () => {
    await withAgentFleet(async (arranged) => {
      const entityId = await insertPullRequest(arranged);
      const { session } = await spawnBusyThread(arranged);
      const comments: ReviewComment[] = [];
      for (let index = 0; index < MAX_REVIEW_COMMENTS_PER_INPUT; index += 1) {
        comments.push(
          await createComment(arranged, session.id, entityId, `Note ${String(index)}.`),
        );
      }
      await waitForLiveToSettle();
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);
      const pushes: LiveMessage[] = [];
      let answer: Response | undefined;
      await onSocket(arranged.harness.base, (live) =>
        Effect.gen(function* () {
          yield* live.hello({ v: 1, ticket });
          const collected = yield* collectPushes(live, "reviewComment");
          yield* Effect.promise(() => expectHeld(arranged.harness.live, 1, "reviewComment"));
          yield* Effect.promise(async () => {
            answer = await post(
              arranged.harness.base,
              `/api/v1/sessions/${session.id}/review-comments/include`,
              { commentIds: comments.map((comment) => comment.id) },
              arranged.token,
            );
            await waitForLiveToSettle();
          });
          yield* Fiber.interrupt(collected.fiber);
          pushes.push(...collected.received);
        }),
      );

      expect(answer?.status).toBe(200);
      const { results } = (await answer!.json()) as ReviewCommentIncludeResults;
      expect(results.map((result) => result._tag === "included" && result.comment.state)).toEqual(
        comments.map(() => "included"),
      );
      expect(pushes).toHaveLength(1);
      expect(JSON.stringify(pushes[0])).toContain(session.id);
      const sent = await sendWithCommentsOrFail(
        arranged,
        session.id,
        "Fix these.",
        comments.map((comment) => comment.id),
      );
      expect(sent.inputId).toBeTruthy();
      expect((await readComment(arranged, comments[49]!.id)).state).toBe("sent");
    });
  });
});
