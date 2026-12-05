/**
 * The one way to read a live thread for drawing: the records of one agent of
 * a Thread, the blocks built from them, and the live stream that keeps them
 * current. The agent's page and the first moments of a new Thread both draw
 * from it.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { notFound, useRouteContext } from "@tanstack/react-router";
import {
  appendSendingMessages,
  buildSessionAgentState,
  buildSubagentAgentState,
  buildThreadBlocks,
  decideSubagentPose,
  decideThreadPose,
  describeAgent as describeAgentModel,
  findBlockIndexAtPosition,
  isNotFound,
  isSubagentWaiting,
  queryKeys,
  splitQueuedInputs,
  splitSubagentBrief,
  type Pose,
  type ThreadBlock,
} from "@hercule/client-core";
import type { Session, Subagent } from "@hercule/contract";
import {
  forgetGoneThread,
  providerAccountsQuery,
  providersQuery,
  queuedInputsQuery,
  runnersQuery,
  sessionQuery,
  subagentsQuery,
  transcriptQuery,
} from "../../app/queries";
import { buildAgentFaceSeed } from "../subagents/subagent-face";
import { UNREADABLE_STREAM_MESSAGE } from "../session/unreadable-stream";
import { useSessionLive, type AttachOpenParagraph } from "../session/use-session-live";
import type { TranscriptJump } from "./transcript";

/**
 * How long, in milliseconds, a row the transcript's rows do not hold is
 * awaited once no read of the transcript is running. A row can still arrive
 * on the stream, whose replay brings what the rows lack, such as what the
 * agent wrote since the page's rows were cached. After that the row counts as
 * one that does not exist.
 */
const ROW_WAIT_MS = 3000;

/**
 * Returns the error that closes a transcript whose stream the app cannot read,
 * from the moment (an ISO time) the stream became unreadable. `RuntimeNote`
 * draws that time like the time of any other note.
 */
const buildUnreadableStreamBlock = (
  streamUnreadableAt: string,
): Extract<ThreadBlock, { readonly kind: "error" }> => ({
  kind: "error",
  key: "stream-unreadable",
  message: UNREADABLE_STREAM_MESSAGE,
  at: streamUnreadableAt,
});

/** What `useLiveThreadBlocks` returns: what a transcript draws, and the records it was built from. */
export interface LiveThreadBlocks {
  readonly session: Session;
  /** The subagent whose transcript this is. Undefined for the session's own agent. */
  readonly subagent: Subagent | undefined;
  /** All the subagents of the session. */
  readonly subagents: readonly Subagent[];
  /** The brief the subagent's parent gave it. Undefined for the session's own agent, and while the transcript does not hold it yet. */
  readonly brief: string | undefined;
  /** The agent's blocks in reading order, ending with the messages on their way in and an unreadable stream's error. */
  readonly blocks: readonly ThreadBlock[];
  readonly pose: Pose;
  /** The seed of the agent's face. */
  readonly faceSeed: string;
  /** Returns the start of an agent message's meta line for the model slug the message ran on. */
  readonly describeAgent: (model: string) => string;
  readonly attachOpenParagraph: AttachOpenParagraph;
  /** True when the transcript's read found that the thread no longer exists. */
  readonly isGone: boolean;
  /**
   * Where the block that draws the transcript row at the `position` the
   * caller asked for is, as `Transcript`'s `jump` takes it: its index in
   * `blocks`, `"lead"` when it is the brief the subagent's page draws as the
   * lead, `"waiting"` while the row may still arrive, or `"none"` when no
   * block will ever draw it. `undefined` when no position was asked for.
   */
  readonly positionIndex: TranscriptJump["index"] | undefined;
}

/**
 * Reads the thread `sessionId`'s agent, the session's own when `subagentId`
 * is undefined, else that subagent, and keeps it live: the stream and the
 * tap follow the agent while the calling component is mounted. Returns the
 * blocks and what a transcript needs to draw them.
 *
 * Suspends until the reads are loaded, so the caller sits under a Suspense
 * boundary or in a route whose loader has loaded them. Fails with `notFound`
 * when the session has no subagent `subagentId`.
 *
 * The caller is mounted for one agent: the live tail it keeps belongs to
 * `sessionId` and `subagentId`.
 *
 * With a `position`, the result's `positionIndex` says which block draws that
 * row. It is looked up only while a position is asked for. A row the rows do
 * not hold is awaited while the transcript is being read, and for
 * `ROW_WAIT_MS` after that.
 */
export const useLiveThreadBlocks = (
  sessionId: string,
  subagentId: string | undefined,
  position?: number,
): LiveThreadBlocks => {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client, live } = controller;
  const queryClient = useQueryClient();
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const transcript = useSuspenseQuery(transcriptQuery(client, sessionId, subagentId));
  const rows = transcript.data;
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const providers = useSuspenseQuery(providersQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  const subagents = useSuspenseQuery(subagentsQuery(client, sessionId)).data;
  const subagent =
    subagentId === undefined ? undefined : subagents.find((each) => each.id === subagentId);
  // The subagent route's loader has checked that the subagent exists, and a
  // subagent record is never deleted, so this only guards the type. The
  // router acts on a thrown `notFound`, which is a plain descriptor rather
  // than an Error.
  // oxlint-disable-next-line typescript/only-throw-error
  if (subagentId !== undefined && subagent === undefined) throw notFound();
  // `agent` is built in this read's `select`. Query hands back the same
  // `agent` object while its value is equal, so a session update that changes
  // nothing it holds, such as Token Usage or the tool call count, keeps the
  // blocks' `select` below the same function, and Query does not build the
  // blocks again over the whole transcript. A `useMemo` on `session` would not
  // do this: every read of the session is a new object. The compiler caches
  // the blocks' `select` on `agent`, so a stable `agent` keeps it the same
  // function.
  const agent = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: (current) =>
      subagent === undefined
        ? buildSessionAgentState(current)
        : buildSubagentAgentState(subagent, current),
  }).data;
  // The blocks are built in this read's `select`, not from `rows` above.
  // Query compares the new blocks with the previous ones and returns each
  // block that is equal as the same object, so the memoized blocks skip it.
  // Building them in render would make every block new on each stored row.
  // `rows` is the same read without `select`, because `useSessionLive` needs
  // the rows themselves. Query compares by position in the list: when a block
  // appears or disappears earlier in the list (a waiting block once its
  // Request closes), the blocks after it draw once more.
  const threadBlocks = useSuspenseQuery({
    ...transcriptQuery(client, sessionId, subagentId),
    select: (transcriptRows) => buildThreadBlocks(transcriptRows, agent),
  }).data;
  // The messages on their way into the session, drawn from their queued
  // inputs, close the session's own transcript. A subagent takes no
  // messages, so it reads none. Not suspended: the composer reads the same
  // inputs, and the Office drawer's loader does not load them.
  const queued = useQuery({
    ...queuedInputsQuery(client, sessionId),
    enabled: subagentId === undefined,
  }).data;
  const found =
    position === undefined ? undefined : findBlockIndexAtPosition(rows, threadBlocks, position);
  const hasWaitedOut = useHasWaitedOutForRow(
    position,
    found === "not-loaded",
    transcript.isFetching,
  );
  const { attachOpenParagraph, streamUnreadableAt } = useSessionLive({
    live,
    queryClient,
    sessionId,
    subagentId,
    rowsKey: queryKeys.transcript(sessionId, subagentId),
    rows,
    onGone: () => {
      void forgetGoneThread(queryClient, client, controller.threadCopies, sessionId);
    },
  });

  // On a subagent's page, the user message that opens the transcript is the
  // brief its parent gave it, drawn as the brief card rather than as a
  // message nobody typed.
  const { brief, blocks } =
    subagent === undefined
      ? {
          brief: undefined,
          blocks: appendSendingMessages(
            threadBlocks,
            splitQueuedInputs(session, queued ?? []).sending,
            rows,
          ),
        }
      : splitSubagentBrief(threadBlocks);
  const runner =
    session.runnerId === null ? undefined : runners.find((each) => each.id === session.runnerId);
  const account = accounts.find((each) => each.id === session.providerAccountId);
  const shownBlocks =
    streamUnreadableAt === undefined
      ? blocks
      : [...blocks, buildUnreadableStreamBlock(streamUnreadableAt)];
  return {
    session,
    subagent,
    subagents,
    brief,
    blocks: shownBlocks,
    pose:
      subagent === undefined
        ? decideThreadPose(session, runner)
        : decideSubagentPose(subagent.status, isSubagentWaiting(subagent, session.openRequests)),
    faceSeed: buildAgentFaceSeed(sessionId, subagentId),
    describeAgent: (model) => describeAgentModel(providers, account, session.harnessId, model),
    attachOpenParagraph,
    isGone: isNotFound(transcript.error),
    positionIndex:
      found === undefined
        ? undefined
        : readPositionIndex(found, threadBlocks, shownBlocks, subagent !== undefined, hasWaitedOut),
  };
};

/**
 * Returns whether the wait for the row at `position` is over: the rows do not
 * hold it (`isMissing`), no read of them is running (`isReading`), and
 * `ROW_WAIT_MS` have passed since. The wait starts again for another position.
 */
const useHasWaitedOutForRow = (
  position: number | undefined,
  isMissing: boolean,
  isReading: boolean,
): boolean => {
  const [waitedOutFor, setWaitedOutFor] = useState<number>();
  useEffect(() => {
    if (position === undefined || !isMissing || isReading) return;
    const timer = setTimeout(() => {
      setWaitedOutFor(position);
    }, ROW_WAIT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [position, isMissing, isReading]);
  return waitedOutFor === position;
};

/**
 * Returns `Transcript`'s `jump` index for what `findBlockIndexAtPosition`
 * found in `threadBlocks`, the blocks built from the rows. `shownBlocks` are
 * the blocks the page draws: the same blocks, but for the subagent's brief,
 * which its page takes out and draws as the lead (`hasLead`).
 */
const readPositionIndex = (
  found: ReturnType<typeof findBlockIndexAtPosition>,
  threadBlocks: readonly ThreadBlock[],
  shownBlocks: readonly ThreadBlock[],
  hasLead: boolean,
  hasWaitedOut: boolean,
): TranscriptJump["index"] => {
  if (found === "not-loaded") return hasWaitedOut ? "none" : "waiting";
  if (found === "not-drawn") return "none";
  const shown = shownBlocks.indexOf(threadBlocks[found]!);
  if (shown !== -1) return shown;
  return hasLead ? "lead" : "none";
};
