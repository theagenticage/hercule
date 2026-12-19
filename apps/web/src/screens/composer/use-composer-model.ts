import { useRef, useState } from "react";
import {
  useIsMutating,
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  addFilesToShelf,
  applyThreadChoice,
  buildComposerFields,
  buildComposerPlaceholder,
  buildRecentModel,
  applyUploadOutcome,
  describeSendBlock,
  findExpiredShelfKeys,
  markShelfItemsExpired,
  markShelfItemUploading,
  pushRecent,
  queryKeys,
  findResumeBlockedReason,
  buildSubmission,
  removeShelfItem,
  resolveThreadConfig,
  type ComposerFields,
  type HerculeClient,
  type ImageFile,
  type MessageDraft,
  type RecentModel,
  type ShelfItem,
  type Thread,
  type ThreadCatalogs,
  type ResolvedThread,
  type ThreadChoice,
  type ThreadKind,
  type ThreadPicks,
  type UploadQueue,
} from "@hercule/client-core";
import type {
  ContextReference,
  ReviewComment,
  ReviewCommentContextReference,
  SessionInputPayload,
  SessionSpawnInput,
} from "@hercule/contract";
import {
  readLastOpenProfileId,
  readRecentModels,
  rememberOpenProfile,
  writeRecentModels,
} from "../../app/recent-models";
import { mcpServersQuery } from "../../app/screen-queries";
import { useComposerDraft } from "../../app/thread-drafts";
import { useStopAgent } from "../use-stop-agent";
import { threadSendMutationKey } from "../review/use-review-comments";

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
  queryClient.setQueryData<readonly ReviewComment[]>(queryKey, (comments) =>
    comments?.map((comment) =>
      sentIds.has(comment.id) && comment.state !== "sent"
        ? { ...comment, state: "sent", sentInputId: inputId, sentBy: "user" }
        : comment,
    ),
  );
  await queryClient.invalidateQueries({ queryKey });
};

export interface ComposerModel {
  readonly kind: ThreadKind;
  /** What the thread runs with now, the picks included. */
  readonly resolved: ResolvedThread;
  /** Every lock, blocker and resolved pick the composer renders. */
  readonly fields: ComposerFields;
  readonly picks: ThreadPicks;
  /**
   * The runner the model menu judges every entry on: for a draft, the one
   * the user picked or the one a joined workspace decides, and `null` while
   * any runner will do. A running thread ignores it, because its session has
   * a runner of its own.
   */
  readonly menuRunnerId: string | null;
  readonly recent: readonly RecentModel[];
  /** The Model Profile the user had open last in the model menu on this device, or `null`. */
  readonly lastOpenProfileId: string | null;
  /** The unsent text and the images on the shelf. */
  readonly message: MessageDraft;
  /**
   * Why the images stop the message from being sent, such as an upload still
   * running or a model that does not accept images; `null` when they do not.
   */
  readonly attachmentBlock: string | null;
  /** Why the files last attached were left off the shelf; `null` once a later attach or send succeeds. */
  readonly refusal: string | null;
  readonly placeholder: string;
  readonly sendTip: string;
  /** Why the thread can take no input at all; null when it can. */
  readonly readOnly: string | null;
  readonly busy: boolean;
  readonly sending: boolean;
  /** Why the last attempt to start the thread or send the message failed; `null` when it did not. */
  readonly sendError: Error | null;
  /** Why the last attempt to stop the agent failed; `null` when it did not. */
  readonly stopError: Error | null;
  readonly setMessage: (text: string) => void;
  /** Adds images to the shelf and starts their uploads. */
  readonly attachFiles: (files: readonly ImageFile[]) => void;
  readonly removeAttachment: (key: string) => void;
  readonly retryAttachment: (key: string) => void;
  readonly recordThreadChoice: (choice: ThreadChoice) => void;
  /** Remembers on this device that the user opened the profile `profileId` in the model menu. */
  readonly rememberOpenProfile: (profileId: string) => void;
  /**
   * Sends the message, or starts the draft. An active thread's message
   * carries `context`, the Review Comments included in it, when given.
   */
  readonly submit: (context?: readonly ReviewCommentContextReference[]) => void;
  readonly stop: () => void;
}

/**
 * Returns the composer's state and actions for a draft or an active thread.
 * This hook is the only place that handles the difference between the two;
 * the components below it do not know which kind they render.
 *
 * A draft stores no configuration of its own. Its defaults are recomputed on
 * every render and the user's picks are applied on top. So a catalog that
 * arrives late, such as after a login while the draft is open, fills in
 * whatever the user has not picked.
 *
 * The unsent message, its images and the picks are the thread's drafts, so
 * they survive a visit to one of the thread's subagents. An image's upload
 * starts as soon as it is attached, in the app's `uploads` queue; its result
 * goes into the draft even when the composer has unmounted in the meantime.
 * An uploaded image's bytes go into the query cache as its content, so the
 * sent message shows it without downloading it again.
 */
export function useComposerModel(
  thread: Thread,
  catalogs: ThreadCatalogs,
  client: HerculeClient,
  uploads: UploadQueue,
  onSend?: () => void,
): ComposerModel {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [{ message, picks }, changeDraft] = useComposerDraft();
  const [recent, setRecent] = useState(readRecentModels);
  const [lastOpenProfileId, setLastOpenProfileId] = useState(readLastOpenProfileId);
  const [refusal, setRefusal] = useState<string | null>(null);
  const changeShelf = (change: (shelf: readonly ShelfItem[]) => readonly ShelfItem[]): void => {
    changeDraft((draft) => ({
      ...draft,
      message: { ...draft.message, attachments: change(draft.message.attachments) },
    }));
  };
  const startUpload = (item: ShelfItem): void => {
    if (item.file === null) return;
    const { file } = item;
    void uploads.add(item.key, file).then((outcome) => {
      if (outcome.status === "cancelled") return;
      if (outcome.status === "uploaded")
        queryClient.setQueryData(queryKeys.attachmentContent(outcome.attachment.id), file);
      changeShelf((shelf) => applyUploadOutcome(shelf, item.key, outcome));
    });
  };
  // A sent message leaves the shelf, except images attached while it was in
  // flight, which belong to the next message. An image that expired is marked
  // on its tile, so the user knows which one to attach again.
  const clearSentShelf = (sent: readonly ShelfItem[]): void => {
    const sentKeys = new Set(sent.map((item) => item.key));
    changeShelf((shelf) => shelf.filter((item) => !sentKeys.has(item.key)));
    setRefusal(null);
  };
  const markExpiredImages = (error: unknown, sent: readonly ShelfItem[]): void => {
    const expired = findExpiredShelfKeys(error, sent);
    if (expired.length > 0) changeShelf((shelf) => markShelfItemsExpired(shelf, expired));
  };

  const session = thread.kind === "active" ? thread.session : null;
  const resolved = resolveThreadConfig(catalogs, thread, picks);
  const fields = buildComposerFields(catalogs, resolved);
  // Recent is updated only after a successful send, with the model that
  // send carried (see `submit`), not with the picks as they are by then.
  const rememberRecentModel = (pair: RecentModel | null): void => {
    if (pair === null) return;
    const next = pushRecent(recent, pair);
    setRecent(next);
    writeRecentModels(next);
  };
  // Set by `submit` before it calls `mutate`, and cleared when the send
  // settles. `isPending` reaches the render a tick after `mutate`, so a second
  // Enter in the same tick would still see it false; the ref is set at once.
  const sendingRef = useRef(false);
  const releaseSend = (): void => {
    sendingRef.current = false;
  };
  const spawn = useMutation({
    mutationFn: (sent: {
      readonly payload: SessionSpawnInput;
      readonly shelf: readonly ShelfItem[];
      readonly recent: RecentModel | null;
    }) => client.session.spawn({ payload: sent.payload }),
    onSuccess: (created, sent) => {
      rememberRecentModel(sent.recent);
      clearSentShelf(sent.shelf);
      void navigate({ to: "/threads/$sessionId", params: { sessionId: created.id } });
    },
    onError: (error, sent) => {
      markExpiredImages(error, sent.shelf);
    },
    onSettled: releaseSend,
  });
  // The send is keyed by the thread, so a composer mounted again while its send is still on
  // its way, after the user left the thread and came back, finds it running and waits.
  const sendKey = threadSendMutationKey(session?.id ?? null);
  const inputRunning = useIsMutating({ mutationKey: sendKey }) > 0;
  const input = useMutation({
    mutationKey: sendKey,
    mutationFn: (sent: {
      readonly id: string;
      readonly payload: SessionInputPayload;
      readonly shelf: readonly ShelfItem[];
      /** The picks the request was built from, compared by reference when the send returns. */
      readonly picks: ThreadPicks;
      readonly recent: RecentModel | null;
    }) => client.session.input({ params: { id: sent.id }, payload: sent.payload }),
    onSuccess: async (answer, sent) => {
      rememberRecentModel(sent.recent);
      // The comments it carried are sent now: they leave the chips at once, and the send ends,
      // so Send opens again, only once the thread's comments are read again. A read already on
      // its way, which may hold them as included, is cancelled first, so no chip comes back
      // that a second message could carry again.
      if (sent.payload.context !== undefined)
        await settleSentComments(queryClient, sent.id, sent.payload.context, answer.inputId);
      // Clear the picks only after the updated session is in the cache, so the
      // composer never falls back to the old configuration in between.
      await queryClient.invalidateQueries({ queryKey: queryKeys.session(sent.id) });
      // Text typed while the message was in flight is a new message, so the
      // box is cleared only while it still holds what was sent.
      changeDraft((draft) => ({
        message: {
          ...draft.message,
          text: draft.message.text === sent.payload.text ? "" : draft.message.text,
        },
        // Picks made while the message was in flight belong to the next one.
        picks: draft.picks === sent.picks ? {} : draft.picks,
      }));
      clearSentShelf(sent.shelf);
      void queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sent.id) });
      onSend?.();
    },
    onError: (error, sent) => {
      markExpiredImages(error, sent.shelf);
    },
    onSettled: releaseSend,
  });
  const stopAgent = useStopAgent(client, session?.id ?? null);
  const readOnly =
    session === null
      ? null
      : findResumeBlockedReason(
          session,
          catalogs.workspaces?.find((each) => each.id === session.workspaceId),
        );
  const busy = session?.status === "busy";

  return {
    kind: thread.kind,
    resolved,
    fields,
    picks,
    menuRunnerId: resolved.kind === "draft" ? resolved.menuRunnerId : null,
    recent,
    lastOpenProfileId,
    message,
    attachmentBlock: describeSendBlock(message.attachments, fields.model),
    refusal,
    placeholder: buildComposerPlaceholder({
      readOnly,
      busy,
      active: session !== null,
      pick: fields.workspace.value,
      workspaces: catalogs.workspaces ?? [],
    }),
    sendTip: session === null ? "Start thread ⏎" : "Send ⏎",
    readOnly,
    busy,
    sending: spawn.isPending || inputRunning,
    sendError: spawn.error ?? input.error,
    stopError: stopAgent.error,
    setMessage: (text) => {
      changeDraft((draft) => ({ ...draft, message: { ...draft.message, text } }));
    },
    attachFiles: (files) => {
      // The shelf hands out each image's key as it adds it, so the images are
      // added once here, against the shelf this render holds, and not inside
      // the draft update, which React may run twice.
      const added = addFilesToShelf(message.attachments, files, fields.model);
      const fresh = added.shelf.slice(message.attachments.length);
      setRefusal(added.refusals.length === 0 ? null : added.refusals.join(" "));
      if (fresh.length === 0) return;
      changeShelf((shelf) => [...shelf, ...fresh]);
      fresh.forEach(startUpload);
    },
    removeAttachment: (key) => {
      const item = message.attachments.find((candidate) => candidate.key === key);
      if (item === undefined) return;
      uploads.discard(item);
      changeShelf((shelf) => removeShelfItem(shelf, key));
    },
    retryAttachment: (key) => {
      const item = message.attachments.find((candidate) => candidate.key === key);
      if (item === undefined) return;
      changeShelf((shelf) => markShelfItemUploading(shelf, key));
      startUpload(item);
    },
    recordThreadChoice: (choice) => {
      changeDraft((draft) => ({ ...draft, picks: applyThreadChoice(draft.picks, choice) }));
    },
    rememberOpenProfile: (profileId) => {
      setLastOpenProfileId(profileId);
      rememberOpenProfile(profileId);
    },
    submit: (context) => {
      // A second Enter or click before the first send settles is ignored, so
      // one message is never sent twice.
      if (
        sendingRef.current ||
        spawn.isPending ||
        queryClient.isMutating({ mutationKey: sendKey }) > 0
      )
        return;
      // A draft's picked servers are checked against the servers the cache holds, which
      // are read only once the user opened its list of servers.
      const servers = queryClient.getQueryData(mcpServersQuery(client).queryKey);
      const sent = buildSubmission(
        resolved,
        message,
        servers === undefined ? undefined : new Set(servers.items.map((each) => each.id)),
      );
      sendingRef.current = true;
      const shelf = message.attachments;
      // Taken from the picks and the resolved thread this send was built
      // from, so a pick made while the send runs does not change what Recent
      // remembers.
      const recent = buildRecentModel(picks, resolved);
      switch (sent.kind) {
        case "spawn":
          return spawn.mutate({ payload: sent.input, shelf, recent });
        case "input":
          return input.mutate({
            id: sent.sessionId,
            payload: context === undefined ? sent.payload : { ...sent.payload, context },
            shelf,
            picks,
            recent,
          });
      }
    },
    stop: () => {
      stopAgent.stop();
    },
  };
}
