import { useSyncExternalStore, type JSX, type Ref } from "react";
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
  type QueryClient,
} from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  applyThreadChoice,
  buildComposerFields,
  buildComposerPlaceholder,
  buildPendingModelNote,
  buildRecentModel,
  buildSubmission,
  buildThreadWorkspaceLabel,
  findExpiredShelfKeys,
  findArrowUpEditTarget,
  findResumeBlockedReason,
  holdsMessageContent,
  formatAccessMode,
  isMutationRunning,
  locateShownRequest,
  markShelfItemsExpired,
  queryKeys,
  readErrorMessage,
  resolveThreadConfig,
  resolveWorkKey,
  splitQueuedInputs,
  type RecentModel,
  type ShelfItem,
  type ThreadCatalogs,
  type ThreadChoice,
  type ThreadPicks,
} from "@hercule/client-core";
import {
  buildReviewContext,
  countCommentsOverLimit,
  listIncludedComments,
  showsReviewRow,
} from "@hercule/client-core/changes";
import type { ContextReference, ReviewComment, SessionInputPayload } from "@hercule/contract";
import {
  harnessesQuery,
  modelProfilesQuery,
  projectsQuery,
  providerAccountsQuery,
  providersQuery,
  queuedInputsQuery,
  resourcesQuery,
  reviewCommentsQuery,
  runnersQuery,
  sessionQuery,
  readSkillsIfStale,
  sessionSkillsQuery,
  threadsQuery,
  workspacesQuery,
} from "../../app/queries";
import { useAwaitingFirstPush } from "../../app/live";
import { readRecentModels, rememberRecentModel } from "../../app/recent-models";
import { useShownRequestId } from "../../app/request-drafts";
import { useWindowVisible } from "../../app/window-visibility";
import { BranchIcon } from "../../icons/branch";
import { LaptopIcon } from "../../icons/laptop";
import { ShieldIcon } from "../../icons/shield";
import { WorkspaceIcon } from "../../icons/workspace";
import { useComposerImages } from "../attachments/use-composer-images";
import { ComposerFrame } from "../session/composer-frame";
import { useSendOnMenuCommand } from "../session/send-key";
import { MESSAGE_HISTORY_KEY, useComposerAnswer } from "../session/use-composer-answer";
import { useTypingGuard } from "../session/use-typing-guard";
import { TallyPill } from "../subagents/tally-pill";
import { useStopAgent } from "../use-stop-agent";
import { AgentRequestDock } from "./agent-request-dock";
import { ModelPick, OptionsPick } from "./composer-picks";
import { PlusMenu } from "./plus-menu";
import { QueuedInputs } from "./queued-inputs";
import { useQueuedEdit } from "./use-queued-edit";
import { QueuedReviewChips, ReviewChips } from "../review/review-chips";
import { reviewCommentMutationKey, threadSendMutationKey } from "../review/use-review-comments";
import { useHasSidePane } from "../side-pane/use-side-pane";
import { WorkspaceDetailsTrigger } from "../workspace/details-trigger";

/**
 * The id of a thread's message field. The shell focuses the field by this id
 * when a thread opens from the command palette.
 */
export const THREAD_MESSAGE_ID = "thread-message";

/**
 * Whether the `+` menu's MCP servers row works while the composer answers an
 * agent's question. It edits the thread's list, not the answer, so it does.
 * Set it to `false` to draw the row off, as the attach row is while
 * answering, with `SERVERS_OFF_WHILE_ANSWERING` as the reason. This is the
 * one place that decides it. Decided by Rogier, 2026-11-22.
 */
const SERVERS_WORK_WHILE_ANSWERING = true;
const SERVERS_OFF_WHILE_ANSWERING = "Not while answering a question";

/** What a thread holds before its comments are read. */
const NO_COMMENTS: readonly ReviewComment[] = [];

/**
 * Marks the comments `context` carried with the input `inputId` of the
 * thread `sessionId` as sent in the thread's list, and reads the list again.
 * Resolves once the read has answered. A read already on its way is
 * cancelled first, so it cannot answer with them still included.
 */
const settleSentComments = async (
  queryClient: QueryClient,
  sessionId: string,
  context: readonly ContextReference[],
  inputId: string,
): Promise<void> => {
  const queryKey = queryKeys.reviewComments(sessionId);
  const sentIds = new Set(
    context.flatMap((reference) =>
      reference.kind === "reviewComment" ? [reference.commentId] : [],
    ),
  );
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData<readonly ReviewComment[]>(queryKey, (held) =>
    held?.map((comment) =>
      sentIds.has(comment.id) && comment.state !== "sent"
        ? { ...comment, state: "sent", sentInputId: inputId, sentBy: "user" }
        : comment,
    ),
  );
  await queryClient.invalidateQueries({ queryKey });
};

/** What one send carried: the request, and the images and picks it was built from. */
interface SentSubmission {
  readonly payload: SessionInputPayload;
  readonly attachments: readonly ShelfItem[];
  /**
   * The picks the request was built from. They are compared by reference with
   * the picks held when the send returns, so picks made meanwhile are kept.
   */
  readonly picks: ThreadPicks;
  /** The model this send picked, to remember in Recent once it succeeds, or `null` when it picked none. */
  readonly recent: RecentModel | null;
}

/**
 * Renders the thread's composer in a `ComposerFrame`, floating over the
 * bottom of the transcript. From top to bottom:
 *
 * - the tally pill, while the thread has subagents, see `TallyPill`;
 * - the queued inputs, see `QueuedInputs`;
 * - the dock, while the session waits on a Request, with the pager line
 *   above it when there is one, see `AgentRequestDock`;
 * - the card: the shelf of attached images, the message field, then a row
 *   with the `+` menu (Attach an image, and the thread's MCP servers, see
 *   `PlusMenu`), the access mode,
 *   the model options when the model has any, the model, Dictate, and Send,
 *   or Stop while a turn runs;
 * - the lip under the card: where the thread works, and on which machine.
 *
 * While the dock shows a question the agent asked, the composer answers it
 * instead (`useComposerAnswer`): the field shows and edits the shown
 * question's own answer, and Send gives way to Previous and the step button,
 * with Stop beside them while a turn runs. The field then takes text only, no
 * images and no skills. The Message Draft below is kept as it is and comes
 * back when the Request closes, or when the dock shows another Request. A
 * question does not take over while the user is typing a message: it waits
 * until they pause, send, or leave the field (`useTypingGuard`).
 *
 * ⏎ in the field sends the message and ⇧⏎ starts a new line. The controller
 * opens a turn with a message sent to an idle thread, and queues one sent
 * while a turn runs. Stop stops everything the session runs: its own
 * agent's turn and every running subagent (`useStopAgent`). A thread that has
 * exited and cannot be resumed takes no message: its field is read-only
 * and its menus do not open.
 *
 * The model and its options can change on a thread that has started, within
 * the account it started on. A pick applies to the next message, which
 * carries it, and a note in the row says so until then. The access mode,
 * the workspace and the machine are fixed once the thread starts, so they
 * are plain text, with the reason as their tooltip.
 *
 * Images come in by paste, drop and Attach, see `useComposerImages`. A
 * message can be images alone. Send waits while an upload runs, has failed
 * or has expired, and while the model takes no images; the notice under the
 * field says which.
 *
 * `$` in the field lists the thread's skills and `/` its commands (see
 * `MessageField`). The skills are read when the composer mounts, unless the
 * thread takes no input, and again when a list opens and they are more than
 * a few seconds old.
 *
 * What the composer holds and has not sent, the text, the images and the picks, is kept
 * per thread in the controller's `pendingSubmissions` rather than here, so
 * it is still there when the user comes back to the thread.
 *
 * `shrunk`, `onFocusChange`, `scrollTranscriptToBottom` and `ref` are the
 * frame's: see `ComposerFrame`. The thread screen decides `shrunk`.
 * `scrollTranscriptToBottom` is also called when a message is sent.
 */
export function ThreadComposer({
  sessionId,
  shrunk,
  onFocusChange,
  scrollTranscriptToBottom,
  ref,
}: {
  readonly sessionId: string;
  readonly shrunk: boolean;
  readonly onFocusChange: (focused: boolean) => void;
  readonly scrollTranscriptToBottom: () => void;
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client, pendingSubmissions } = controller;
  const queryClient = useQueryClient();
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const providers = useSuspenseQuery(providersQuery(client)).data;
  const harnesses = useSuspenseQuery(harnessesQuery(client)).data;
  const modelProfiles = useSuspenseQuery(modelProfilesQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const resources = useSuspenseQuery(resourcesQuery(client)).data;
  const workspaces = useSuspenseQuery(workspacesQuery(client)).data;
  const threads = useSuspenseQuery(threadsQuery(client)).data;
  const queuedInputs = useSuspenseQuery(queuedInputsQuery(client, sessionId)).data;
  const { waiting } = splitQueuedInputs(session, queuedInputs);
  const [shownRequestId] = useShownRequestId(sessionId);
  const pending = useSyncExternalStore(pendingSubmissions.subscribe, () =>
    pendingSubmissions.read(sessionId),
  );
  // The send is keyed by the thread, so a composer mounted again while its
  // send is still on the way, after the user left and came back, finds it
  // running and does not send the message twice.
  const sendKey = threadSendMutationKey(sessionId);
  const sending = useIsMutating({ mutationKey: sendKey }) > 0;

  // No runner is local to the desktop app. A started thread names its own
  // runner, which is the one every field reads.
  const catalogs: ThreadCatalogs = {
    accounts,
    providers,
    harnesses,
    modelProfiles,
    runners,
    thisMacRunnerId: null,
    projects,
    resources,
    workspaces,
    sessions: threads,
  };
  const thread = { kind: "active", session } as const;
  const resolved = resolveThreadConfig(catalogs, thread, pending.picks);
  const { config } = resolved;
  const fields = buildComposerFields(catalogs, resolved);
  const readOnly = findResumeBlockedReason(
    session,
    workspaces.find((each) => each.id === session.workspaceId),
  );
  const busy = session.status === "busy";
  const workspaceLabel = buildThreadWorkspaceLabel(session, workspaces);
  const placeholder = buildComposerPlaceholder({
    readOnly,
    busy,
    active: true,
    pick: fields.workspace.value,
    workspaces,
  });
  const { pill } = fields.model;
  const descriptors = fields.options;
  const note = buildPendingModelNote(resolved);

  const input = useMutation({
    mutationKey: sendKey,
    mutationFn: (sent: SentSubmission) =>
      client.session.input({ params: { id: sessionId }, payload: sent.payload }),
    // Registered here rather than passed to `mutate`, so it also runs when
    // the user has left the thread before the send returns.
    onSuccess: async (answer, sent) => {
      // The comments it carried are sent now: they leave the chips at once, and the send ends,
      // so Send opens again, only once the thread's comments are read again. A read already on
      // its way, which may hold them as included, is cancelled first, so no chip comes back
      // that a second message could carry again.
      if (sent.payload.context !== undefined)
        await settleSentComments(queryClient, sessionId, sent.payload.context, answer.inputId);
      // The picks are cleared only once the session with the new model is in
      // the cache, so the pill never shows the old model in between.
      await queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) });
      pendingSubmissions.clearSent(sessionId, {
        text: sent.payload.text,
        attachments: sent.attachments,
        picks: sent.picks,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });
      if (sent.recent !== null) rememberRecentModel(controller.url, sent.recent);
    },
    // Kept in the pending submission rather than read from `input.error`: a
    // composer mounted again, after the user left and came back, has a
    // mutation of its own, which never saw this send fail.
    onError: (error, sent) => {
      pendingSubmissions.recordFailure(sessionId, readErrorMessage(error));
      // An image the controller swept before the send is marked on its tile,
      // so the user sees which one to attach again.
      const expired = findExpiredShelfKeys(error, sent.attachments);
      if (expired.length > 0)
        pendingSubmissions.updateAttachments(sessionId, (shelf) =>
          markShelfItemsExpired(shelf, expired),
        );
    },
  });
  const stopAgent = useStopAgent(client, sessionId);
  const guard = useTypingGuard();
  const queuedEdit = useQueuedEdit({
    sessionId,
    session,
    waiting,
    model: { imageInput: fields.model.imageInput, modelName: fields.model.modelName },
    readOnly: readOnly !== null,
    onStarted: () => {
      document.getElementById(THREAD_MESSAGE_ID)?.focus();
    },
  });
  const editing = queuedEdit.active;
  // The Request the dock shows, which `AgentRequestDock` decides the same way.
  const shownRequest =
    locateShownRequest(session.openRequests, (request) => request.requestId, shownRequestId)
      ?.request ?? null;
  const answer = useComposerAnswer(sessionId, shownRequest, guard.holding || editing !== null);
  const stopFailure = stopAgent.error === null ? null : readErrorMessage(stopAgent.error);
  const error =
    editing !== null
      ? (editing.failure ?? stopFailure)
      : answer === null
        ? (pending.failure ?? stopFailure)
        : (answer.failure ?? stopFailure);
  const images = useComposerImages({
    storeKey: sessionId,
    shelf: pending.message.attachments,
    imageInput: fields.model.imageInput,
    modelName: fields.model.modelName,
    readOnly: readOnly !== null,
  });
  // Not suspense: skills are an addition to the composer. A thread that has
  // exited takes no message, so it has no use for them.
  const sessionSkills = useQuery({
    ...sessionSkillsQuery(client, sessionId),
    enabled: readOnly === null,
  });
  // The comments included in the next message go with it, so a message of comments alone sends.
  // Send waits until the thread's comments are read as the controller has them now: not only
  // read once, but read again after anything marked them stale, such as the read a send makes
  // of the comments it carried, here or in a composer since closed. What the list held before,
  // or what a send marked sent ahead of that read, never opens Send, so a message never leaves
  // without a chip it should carry. A read that failed says so, with Retry, even over the chips
  // it held. While a chip's or a card's write is on its way, Send waits, so the message never
  // carries the comments as they were before it; and past the most one message carries, it
  // waits too, as the chips' row says.
  const comments = useQuery({
    ...reviewCommentsQuery(client, sessionId),
    subscribed: useWindowVisible(),
  });
  // Send also waits for the controller's first push on the thread's `reviewComment` subscription.
  // The thread reads its comments before it subscribes, so a comment changed in between is not in
  // that read, and the push marks the read stale. Without this wait Send would open on the first
  // read and shut again at the push, and a send in between would be dropped. A subscription that
  // never pushes keeps Send shut; while the live connection is down, nothing waits for it.
  const awaitingCommentsPush = useAwaitingFirstPush(controller.live, "reviewComment");
  const commentsRead = comments.isSuccess && !comments.isStale && !awaitingCommentsPush;
  const commentsFailure = commentsRead ? null : comments.error;
  const included = listIncludedComments(comments.data ?? NO_COMMENTS);
  // The row also shows to add kept comments, when nothing is included yet.
  const rowShows = showsReviewRow(comments.data ?? NO_COMMENTS);
  const writingComments = useIsMutating({ mutationKey: reviewCommentMutationKey(sessionId) }) > 0;
  const hasSidePane = useHasSidePane();
  const canSend =
    readOnly === null &&
    !sending &&
    !images.sendBlocked &&
    commentsRead &&
    !writingComments &&
    countCommentsOverLimit(included) === 0 &&
    (holdsMessageContent(pending.message) || included.length > 0);

  const recordThreadChoice = (choice: ThreadChoice): void => {
    const { picks } = pendingSubmissions.read(sessionId);
    pendingSubmissions.writePicks(sessionId, applyThreadChoice(picks, choice));
  };
  const submit = (): void => {
    // The user is done typing, whether or not the send goes through.
    guard.release();
    // `canSend` is as of the last render: a chip's write pressed since is read here.
    if (
      !canSend ||
      isMutationRunning(queryClient, sendKey) ||
      isMutationRunning(queryClient, reviewCommentMutationKey(sessionId))
    ) {
      return;
    }
    const submission = buildSubmission(resolved, pending.message);
    pendingSubmissions.clearFailure(sessionId);
    if (stopAgent.error !== null) stopAgent.reset();
    images.clearRefusal();
    input.mutate({
      payload: { ...submission.payload, ...buildReviewContext(included) },
      attachments: pending.message.attachments,
      picks: pending.picks,
      recent: buildRecentModel(pending.picks, resolved),
    });
    scrollTranscriptToBottom();
  };
  const sendOrStep =
    editing !== null ? queuedEdit.save : answer === null ? submit : answer.step.onStep;
  useSendOnMenuCommand(sendOrStep);
  const hasStashedDraft = holdsMessageContent(pending.message);
  const openArrowUpEdit = (): void => {
    const target = findArrowUpEditTarget(waiting);
    if (target !== undefined) queuedEdit.start(target);
  };
  const stop = (): void => {
    // `useStopAgent` already ignores a second stop, but Stop is only
    // `aria-disabled` while one is in flight, so it can still be clicked:
    // such a click must not clear the send failure either.
    if (stopAgent.isPending) return;
    pendingSubmissions.clearFailure(sessionId);
    stopAgent.stop();
  };

  return (
    <ComposerFrame
      fieldId={THREAD_MESSAGE_ID}
      text={editing?.text ?? answer?.text ?? pending.message.text}
      onTextChange={
        editing !== null
          ? queuedEdit.writeText
          : (answer?.onTextChange ??
            ((text) => {
              guard.holdAfterEdit();
              pendingSubmissions.writeText(sessionId, text);
            }))
      }
      placeholder={
        editing !== null ? "Edit queued message..." : (answer?.placeholder ?? placeholder)
      }
      readOnly={readOnly !== null || (editing !== null ? queuedEdit.busy : answer?.locked === true)}
      canSend={canSend}
      onSend={sendOrStep}
      onEscape={editing !== null ? queuedEdit.cancel : undefined}
      onArrowUpWhenEmpty={
        editing === null && answer === null && readOnly === null ? openArrowUpEdit : undefined
      }
      editing={editing !== null}
      stop={busy ? { stopping: stopAgent.isPending, onStop: stop } : undefined}
      error={error}
      notice={
        editing !== null ? queuedEdit.notice : answer === null ? images.notice : answer.notice
      }
      attachments={
        editing !== null ? queuedEdit.attachments : (answer?.attachments ?? images.attachments)
      }
      skills={
        editing !== null || answer === null
          ? {
              skills: sessionSkills.data?.items,
              failure:
                sessionSkills.error === null ? undefined : readErrorMessage(sessionSkills.error),
              refreshIfStale: () => {
                readSkillsIfStale(queryClient, sessionSkillsQuery(client, sessionId));
              },
            }
          : undefined
      }
      step={editing !== null ? queuedEdit.step : answer?.step}
      renderPlus={(attach) => (
        <PlusMenu
          target={{ kind: "started", session }}
          attach={attach}
          serversOff={
            editing === null && answer !== null && !SERVERS_WORK_WHILE_ANSWERING
              ? SERVERS_OFF_WHILE_ANSWERING
              : null
          }
        />
      )}
      historyKey={
        editing !== null
          ? `queued-edit:${editing.inputId}`
          : (answer?.historyKey ?? MESSAGE_HISTORY_KEY)
      }
      aboveField={
        editing !== null ? (
          <>
            <div className="composer-edit-banner" role="status">
              <span>Editing queued message</span>
              <span className="composer-edit-banner-hint">
                {hasStashedDraft ? "Draft kept · Esc to cancel" : "Esc to cancel"}
              </span>
            </div>
            {editing.carriedCommentIds.length === 0 ? null : (
              <QueuedReviewChips sessionId={sessionId} ids={editing.carriedCommentIds} />
            )}
          </>
        ) : // While the composer answers a question, the answer carries no comments. With no chip
        // and no failure, nothing is passed, so the card keeps no room for a row it does not draw.
        answer === null && (commentsFailure !== null || rowShows) ? (
          <>
            {commentsFailure === null ? null : (
              <p className="composer-review-failure" role="alert">
                <span>
                  Could not read this thread's review comments, so the message waits:{" "}
                  {readErrorMessage(commentsFailure)}
                </span>
                <button
                  type="button"
                  className="btn btn--sm btn--quiet"
                  onClick={() => {
                    void comments.refetch();
                  }}
                >
                  Retry
                </button>
              </p>
            )}
            {rowShows ? (
              <ReviewChips
                sessionId={sessionId}
                workKey={hasSidePane ? resolveWorkKey(session) : undefined}
                workspaceId={session.workspaceId ?? undefined}
              />
            ) : null}
          </>
        ) : null
      }
      onFieldBlur={guard.release}
      // Only a composition in the Message Draft holds off a question. While
      // answering or editing a queued message, the hold is not needed.
      onComposingChange={editing === null && answer === null ? guard.reportComposing : undefined}
      start={
        <>
          <span className="pick" title={fields.accessMode.locked ?? undefined}>
            <ShieldIcon size={14} />
            {formatAccessMode(fields.accessMode.value)}
          </span>
          {descriptors === null ? null : (
            <OptionsPick
              descriptors={descriptors}
              selected={config.options}
              modelName={pill.name}
              disabled={readOnly !== null || editing !== null}
              onChoose={recordThreadChoice}
            />
          )}
        </>
      }
      note={editing !== null ? null : note}
      end={
        <ModelPick
          pill={pill}
          catalogs={catalogs}
          config={config}
          kind="active"
          runnerId={null}
          disabled={readOnly !== null || editing !== null}
          readRecent={() => readRecentModels(controller.url)}
          onChoose={recordThreadChoice}
        />
      }
      above={
        <>
          <div className="fold tally-fold">
            <TallyPill sessionId={sessionId} />
          </div>
          <div className="fold">
            <QueuedInputs
              sessionId={sessionId}
              editingInputId={editing?.inputId ?? null}
              startingEditId={queuedEdit.startingId}
              startFailure={queuedEdit.startFailure}
              onEdit={queuedEdit.start}
            />
          </div>
          <AgentRequestDock sessionId={sessionId} pageSubagentId={undefined} composerBelow />
        </>
      }
      below={
        <div className="fold">
          <div className="lip">
            {workspaceLabel.map((piece, index) => {
              // A label holds at most one piece of each kind.
              const content = (
                <>
                  {piece.kind === "branch" ? (
                    <>
                      <BranchIcon size={13} />
                      <span>{piece.text}</span>
                      {piece.startedFrom === null ? null : (
                        <>
                          {" "}
                          <span className="faint">{piece.startedFrom}</span>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <WorkspaceIcon size={13} />
                      {piece.text}
                    </>
                  )}
                </>
              );
              return index === 0 && session.workspaceId !== null ? (
                <span key={index}>
                  <WorkspaceDetailsTrigger workspaceId={session.workspaceId}>
                    {content}
                  </WorkspaceDetailsTrigger>
                </span>
              ) : (
                <span key={index} title={fields.workspace.locked ?? undefined}>
                  {content}
                </span>
              );
            })}
            <span className="spacer" />
            <span title={fields.machine.locked ?? undefined}>
              <LaptopIcon size={13} />
              {fields.machine.label}
            </span>
          </div>
        </div>
      }
      shrunk={shrunk}
      onFocusChange={onFocusChange}
      scrollMessagesToBottom={scrollTranscriptToBottom}
      ref={ref}
    />
  );
}
