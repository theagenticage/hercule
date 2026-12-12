/**
 * Helpers for tests of how a thread's transcript is read: a stubbed
 * controller that answers a transcript read as the controller pages it, and
 * a thread long enough that its first open reads it in two steps.
 */
import type { TranscriptRow } from "@hercule/contract";
import {
  buildErrorBody,
  buildTranscript,
  type Answer,
  type Call,
  type ThreadRecords,
  type TranscriptStep,
} from "./testing";

/**
 * Returns `thread` with a transcript of `turns` turns of 6 rows each, every
 * turn a user message "Question N" and an answer: long enough that its first
 * open reads the latest turns before the rest.
 */
export const buildLongThread = (thread: ThreadRecords, turns: number): ThreadRecords => ({
  ...thread,
  transcript: buildTranscript(
    thread.session.id,
    "2026-09-08T10:00:00.000Z",
    Array.from({ length: turns }, (_, turn): TranscriptStep[] => {
      const turnId = `t${String(turn)}`;
      const user = { turnId, itemId: `${turnId}-user`, kind: "user_message" } as const;
      const answer = { turnId, itemId: `${turnId}-answer`, kind: "assistant_message" } as const;
      return [
        [turn, { _tag: "turn.started", turnId }],
        [turn, { _tag: "item.started", ...user, detail: { text: `Question ${String(turn)}` } }],
        [turn, { _tag: "item.completed", ...user, status: "completed" }],
        [turn, { _tag: "item.started", ...answer }],
        [turn, { _tag: "item.completed", ...answer, status: "completed" }],
        [turn, { _tag: "turn.completed", turnId, state: "completed" }],
      ];
    }).flat(),
  ),
});

/**
 * Returns the handler for a read of a transcript that answers from `thread`
 * as the controller does: the subagent's rows when it names a subagent, paged
 * as `pageTranscriptRows` pages them, and `not_found` for a subagent the
 * thread has no transcript for.
 */
export const answerTranscriptRead =
  (thread: ThreadRecords) =>
  (call: Call): Answer => {
    const query = new URLSearchParams(call.search);
    const subagentId = query.get("subagentId");
    const rows = subagentId === null ? thread.transcript : thread.subagentTranscripts?.[subagentId];
    if (rows === undefined) {
      return {
        status: 404,
        body: buildErrorBody("not_found", `no subagent ${String(subagentId)}`),
      };
    }
    return { body: pageTranscriptRows(rows, call.search) };
  };

/**
 * Returns the page of `rows` a transcript read with the query `search` gets,
 * as the controller pages them: only the rows above `after` when the read has
 * one, newest first when it sorts by `position:desc`, at most `limit` rows,
 * and a `nextCursor` while rows remain. The cursor is the position of the
 * page's last row, which the controller would encode opaquely.
 */
export const pageTranscriptRows = (
  rows: readonly TranscriptRow[],
  search: string,
): { readonly items: readonly TranscriptRow[]; readonly nextCursor?: string } => {
  const query = new URLSearchParams(search);
  const after = Number(query.get("after") ?? 0);
  const isNewestFirst = query.get("sort") === "position:desc";
  const cursor = query.get("cursor");
  const ordered = rows.filter((row) => row.position > after);
  if (isNewestFirst) ordered.reverse();
  const start =
    cursor === null ? 0 : ordered.findIndex((row) => row.position === Number(cursor)) + 1;
  const limit = Number(query.get("limit") ?? ordered.length);
  const items = ordered.slice(start, start + limit);
  return start + limit < ordered.length
    ? { items, nextCursor: String(items.at(-1)!.position) }
    : { items };
};

/** Returns the `after` and `subagentId` of each transcript read in `calls`, as the app sent them. */
export const readTranscriptReads = (
  calls: readonly { readonly path: string; readonly search: string }[],
  sessionId: string,
): { readonly after: string | null; readonly subagentId: string | null }[] =>
  calls
    .filter((call) => call.path === `/api/v1/sessions/${sessionId}/transcript`)
    .map((call) => {
      const query = new URLSearchParams(call.search);
      return { after: query.get("after"), subagentId: query.get("subagentId") };
    });
