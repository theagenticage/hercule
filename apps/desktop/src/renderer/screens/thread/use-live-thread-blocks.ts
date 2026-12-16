/**
 * The one way to read a live thread for drawing: the records of one agent of
 * a Thread, the blocks built from them, and the live stream that keeps them
 * current. The agent's page and the first moments of a new Thread both draw
 * from it.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { noop, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { notFound, useRouteContext } from "@tanstack/react-router";
import {
  appendSendingMessages,
  appendUnsentMessages,
  buildSessionAgentState,
  buildSubagentAgentState,
  buildThreadBlocks,
  decideSubagentPose,
  decideThreadPose,
  describeAgent as describeAgentModel,
  findBlockIndexAtPosition,
  findWorkspaceFailure,
  isNotFound,
  isSubagentWaiting,
  pickUnsentInputs,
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
  readTranscriptExtent,
  runnersQuery,
  sessionQuery,
  subagentsQuery,
  transcriptQuery,
  unsentInputsQuery,
} from "../../app/queries";
import { buildAgentFaceSeed } from "../subagents/subagent-face";
import { UNREADABLE_STREAM_MESSAGE } from "../session/unreadable-stream";
import { useSessionLive, type AttachOpenParagraph } from "../session/use-session-live";
import type { MessageJump } from "../session/message-list";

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
   * caller asked for is, as `Transcript`'s `jump` takes it: its index among
   * the transcript's items, where the subagent's page draws the brief as
   * item 0, the lead, and the blocks after it. `"waiting"` while the row may
   * still arrive, or `"none"` when no block will ever draw it. `undefined`
   * when no position was asked for.
   */
  readonly positionIndex: MessageJump["index"] | undefined;
  /**
   * Whether the blocks lack the agent's earlier turns, because the thread
   * opened with its latest turns only (see `transcriptQuery`): `reading`
   * while they are read, `failed` once that read has failed, undefined when
   * the blocks hold the whole transcript.
   */
  readonly earlierTurns: "reading" | "failed" | undefined;
  /** Reads the earlier turns again, after `earlierTurns` became `failed`. */
  readonly readEarlierTurns: () => void;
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
 * not hold is awaited while the transcript is being read. When no read is
 * running, the transcript is read once more, because the rows can lack what
 * the agent wrote since they were cached. The row does not exist when that
 * read lacks it too, or fails.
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
  // How much of the transcript the cache holds, followed as a store of its
  // own: it changes together with the cached rows, but is not part of them,
  // so a memoized read of it would keep the first answer.
  const extent = useSyncExternalStore(
    (onChange) => queryClient.getQueryCache().subscribe(onChange),
    () => readTranscriptExtent(queryClient, sessionId, subagentId),
  );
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
    select: (transcriptRows) => buildThreadBlocks(transcriptRows, agent, extent),
  }).data;
  // The messages on their way into the session, drawn from their queued
  // inputs, close the session's own transcript. A subagent takes no
  // messages, so it reads none. Not suspended: the composer reads the same
  // inputs, and the Office drawer's loader does not load them.
  const queued = useQuery({
    ...queuedInputsQuery(client, sessionId),
    enabled: subagentId === undefined,
  }).data;
  // A thread whose workspace could not be made never sent what the user
  // wrote. Its page reads the inputs to show them, and no other page does.
  const failure =
    subagentId === undefined && session.status === "exited" && extent === "whole"
      ? findWorkspaceFailure(rows)
      : null;
  const inputs = useQuery({
    ...unsentInputsQuery(client, sessionId),
    enabled: failure !== null,
  }).data;
  const found =
    position === undefined ? undefined : findBlockIndexAtPosition(rows, threadBlocks, position);
  const isRowAbsent = useIsRowAbsent(
    sessionId,
    subagentId,
    found === "waiting" ? position : undefined,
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

  // Until the inputs are read, or when the read fails, the page still says why
  // the workspace failed.
  const appendFailure = (blocks: readonly ThreadBlock[]): readonly ThreadBlock[] =>
    failure === null
      ? blocks
      : appendUnsentMessages(blocks, rows, failure, pickUnsentInputs(inputs ?? [], failure));

  // On a subagent's page, the user message that opens the transcript is the
  // brief its parent gave it, drawn as the brief card rather than as a
  // message nobody typed.
  const { brief, blocks } =
    subagent === undefined
      ? {
          brief: undefined,
          blocks: appendFailure(
            appendSendingMessages(
              threadBlocks,
              splitQueuedInputs(session, queued ?? []).sending,
              rows,
              extent,
            ),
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
    earlierTurns: extent === "whole" ? undefined : transcript.isFetching ? "reading" : "failed",
    readEarlierTurns: () => {
      void queryClient
        .fetchQuery({ ...transcriptQuery(client, sessionId, subagentId), staleTime: 0 })
        .catch(noop);
    },
    positionIndex: readPositionIndex(
      found,
      isRowAbsent,
      threadBlocks,
      shownBlocks,
      // The lead above the blocks: the subagent's, or the line about the
      // earlier turns (see `AgentPage`).
      subagent === undefined && extent === "whole" ? 0 : 1,
    ),
  };
};

/**
 * Returns whether the transcript, read again, lacks the row at `position`, or
 * the read failed. `position` is the row the rows do not hold, or undefined
 * when none is awaited. The read is the transcript's own query, refreshed
 * once per `position`: a read already running is reused, not started again.
 * It answers false until it has ended, and again once `position` is
 * undefined, so the same position asked for later is read anew.
 */
const useIsRowAbsent = (
  sessionId: string,
  subagentId: string | undefined,
  position: number | undefined,
): boolean => {
  const { controller } = useRouteContext({ from: "/_connected" });
  const queryClient = useQueryClient();
  const [absent, setAbsent] = useState<number>();
  if (position === undefined && absent !== undefined) setAbsent(undefined);
  useEffect(() => {
    if (position === undefined) return;
    let isCurrent = true;
    const end = () => {
      if (isCurrent) setAbsent(position);
    };
    queryClient
      .fetchQuery({ ...transcriptQuery(controller.client, sessionId, subagentId), staleTime: 0 })
      .then((rows) => {
        if (!rows.some((row) => row.position === position)) end();
      }, end);
    return () => {
      isCurrent = false;
    };
  }, [queryClient, controller.client, sessionId, subagentId, position]);
  return position !== undefined && absent === position;
};

/**
 * Returns `Transcript`'s `jump` index for what `findBlockIndexAtPosition`
 * found in `threadBlocks`, the blocks built from the rows. `shownBlocks` are
 * the blocks the page draws: the same blocks, but for the subagent's brief,
 * which its page takes out and draws as the lead, item 0, ahead of the
 * blocks (`leadCount` is 1 there).
 */
const readPositionIndex = (
  found: ReturnType<typeof findBlockIndexAtPosition> | undefined,
  isRowAbsent: boolean,
  threadBlocks: readonly ThreadBlock[],
  shownBlocks: readonly ThreadBlock[],
  leadCount: number,
): MessageJump["index"] | undefined => {
  if (found === "waiting") return isRowAbsent ? "none" : "waiting";
  if (found === undefined || found === "none") return found;
  const shown = shownBlocks.indexOf(threadBlocks[found]!);
  return shown === -1 ? 0 : shown + leadCount;
};
