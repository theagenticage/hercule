/**
 * A thread's Review Comments as the app reads and changes them (spec 17
 * §Change views, Review Comments): the Changes margin, the composer's chips,
 * the queued inputs and the Thread Card all read the same live list.
 */
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import type { HerculeClient } from "@hercule/client-core";
import {
  choosePostingAccount,
  createQuoteComment,
  includeKeptComments,
  planIncludeKept,
  putReviewComment,
  type PostingAccount,
} from "@hercule/client-core/changes";
import type {
  ReviewComment,
  ReviewCommentCreateInput,
  ReviewCommentUpdateInput,
  SettingsState,
} from "@hercule/contract";
import {
  connectionsQuery,
  resourcesQuery,
  reviewCommentsQuery,
  sessionQuery,
  settingsQuery,
  taskLinkedEntitiesQuery,
} from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { entityReviewThreadsQuery, readSourceAgain } from "../changes/changes-queries";

/** What a thread holds before its comments are read. */
const NO_COMMENTS: readonly ReviewComment[] = [];

/**
 * Returns the Review Comments of the thread `sessionId` the app draws (open,
 * included and sent), oldest first, and none until they are read. A
 * `reviewComment` push reads them again; while the window is hidden, it
 * draws nothing (`subscribed`).
 */
export function useReviewComments(sessionId: string): readonly ReviewComment[] {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const visible = useWindowVisible();
  return (
    useQuery({ ...reviewCommentsQuery(client, sessionId), subscribed: visible }).data ?? NO_COMMENTS
  );
}

/**
 * The key of every write to the Review Comments of the thread `sessionId`.
 * The composer waits while one runs (`useIsMutating`), so a message never
 * sends the chips as they were before a press that is still on its way.
 */
export const reviewCommentMutationKey = (sessionId: string) =>
  ["review-comment-write", sessionId] as const;

/**
 * The key of the send of the thread `sessionId`'s next message, the one
 * mutation that carries the included comments and marks them sent.
 */
export const threadSendMutationKey = (sessionId: string) => ["thread-input", sessionId] as const;

/**
 * Writes `comment`, an answer of the controller, into the list of its own
 * thread, unless the list holds a newer one (`putReviewComment`).
 */
export const putIntoComments = (
  queryClient: QueryClient,
  client: HerculeClient,
  comment: ReviewComment,
): void => {
  queryClient.setQueryData(reviewCommentsQuery(client, comment.sessionId).queryKey, (comments) =>
    comments === undefined ? undefined : putReviewComment(comments, comment),
  );
};

/**
 * Reads the list of the thread `owner` again; a write that settles waits
 * for the read. A read on its way is cancelled first: Query sends a new
 * read in its place only when the list holds data, so the first read of a
 * list, sent before the write, would otherwise answer for it, without the
 * write.
 */
export const settleComments = async (
  queryClient: QueryClient,
  client: HerculeClient,
  owner: string,
): Promise<void> => {
  const { queryKey } = reviewCommentsQuery(client, owner);
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
};

/** Picks the user's default GitHub account from the settings, null when none is set. */
const pickDefaultConnectionId = (settings: SettingsState): string | null =>
  settings.user["github.defaultConnectionId"] ?? null;

/** One change to a comment: its new fields, or its deletion. */
type CommentChange =
  | { readonly comment: ReviewComment; readonly update: ReviewCommentUpdateInput }
  | { readonly comment: ReviewComment; readonly delete: true };

/** What a caller can do to the comments of one thread, with the state of its last call. */
export interface ReviewCommentActions {
  /**
   * Writes the user's comment `payload` for the thread `sessionId`, and keeps
   * it: it starts `open`, and goes with a message only once the user includes
   * it. Resolves once it is saved; rejects with why not.
   */
  readonly create: (sessionId: string, payload: ReviewCommentCreateInput) => Promise<void>;
  /**
   * Writes the user's comment `payload` for the thread `sessionId` and
   * includes it in the next message: a quote of an outside review thread
   * with its `origin` (`buildThreadCommentInput`), added to the message. When
   * the session already has an active comment quoting that thread, the
   * controller answers with it, and it is included. Resolves once it is
   * saved; rejects with why not.
   */
  readonly quote: (sessionId: string, payload: ReviewCommentCreateInput) => Promise<void>;
  /** Changes a comment's state or text, or deletes it. */
  readonly change: (change: CommentChange) => void;
  /**
   * Includes the user's kept comments in the next message, as many as it has
   * room for (`planIncludeKept`), planned from a fresh read of the thread's
   * list, one write after another (`includeKeptComments`). A write that fails
   * leaves the others to go on; `error` then says how many failed, and those
   * that worked stay included. It starts nothing while a write to the
   * thread's comments or its send is on its way.
   */
  readonly includeKept: () => void;
  /** Gives the user's `comment` the text `body`. Resolves once it is saved; rejects with why not. */
  readonly edit: (comment: ReviewComment, body: string) => Promise<void>;
  /**
   * Posts the user's `comment` to its pull request on GitHub. Once it is
   * posted, the pull request's review threads are read again, without the
   * post waiting for it, so the GitHub thread replaces the card.
   */
  readonly publish: (comment: ReviewComment) => void;
  /** Whether this caller's post runs. */
  readonly publishing: boolean;
  /** Why this caller's last post failed, or null. Posting again is safe. */
  readonly publishError: Error | null;
  /**
   * Whether any write to the thread's comments runs, this caller's or
   * another's, such as "Add all to message", or the thread's send does: the
   * caller's buttons wait, so no two writes can include more than one
   * message carries, and none changes comments a send is carrying.
   */
  readonly pending: boolean;
  /** Why the last call failed, or null once a later call has worked. */
  readonly error: Error | null;
}

/**
 * Returns the GitHub account a comment of the thread `sessionId` on the pull
 * request `entityId` is posted as, or why no account can be chosen
 * (`choosePostingAccount`): the Connection its repository designates, else
 * the user's default. The pull request is one the thread's Task links, as
 * the Entity surface that shows the comment holds it, read from the Task's
 * links the thread's loader reads. Undefined until those reads answer, and
 * while the Task does not link `entityId`. With no `entityId` it names none.
 */
export function usePostingAccount(
  sessionId: string,
  entityId: string | undefined,
): PostingAccount | undefined {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const connections = useQuery(connectionsQuery(client)).data;
  const resources = useQuery(resourcesQuery(client)).data;
  const defaultConnectionId = useQuery({
    ...settingsQuery(client),
    select: pickDefaultConnectionId,
  }).data;
  const taskId = useQuery({
    ...sessionQuery(client, sessionId),
    select: (session) => session.taskId,
    enabled: entityId !== undefined,
  }).data;
  const entity = useQuery({
    ...taskLinkedEntitiesQuery(client, taskId ?? ""),
    select: (linked) => linked.find(({ id }) => id === entityId),
    enabled: entityId !== undefined && taskId !== undefined,
  }).data;
  return connections === undefined ||
    resources === undefined ||
    defaultConnectionId === undefined ||
    entity === undefined
    ? undefined
    : choosePostingAccount(
        connections,
        resources,
        entity.repository?.target.remote,
        defaultConnectionId,
      );
}

/**
 * Returns the actions on the comments of the thread `sessionId`. Each answer
 * of the controller is written into the list of the thread the write was
 * for, the comment's own session, never the thread shown when it answers, so
 * a card or a chip changes without waiting for the push that follows. An
 * answer older than what the list holds changes nothing (`putReviewComment`).
 * When a write settles, its thread's list is read again, and the write ends
 * only once that read has answered, so the composer's Send, which waits for
 * every write of the thread, opens on the list as the controller has it. A
 * read already on its way when a write settles, the list's first read
 * included, is cancelled and sent again, so the list never ends on a read
 * older than the last write.
 *
 * The user's comment is created `open`, kept on the diff. `quote`
 * is the act of adding to the message: it includes the comment, also when the
 * controller answers with an `open` one that already quotes the same thread
 * (`createQuoteComment`).
 */
export function useReviewCommentActions(sessionId: string): ReviewCommentActions {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const put = (comment: ReviewComment): void => {
    putIntoComments(queryClient, client, comment);
  };
  const settle = (owner: string): Promise<void> => settleComments(queryClient, client, owner);
  const writeKey = reviewCommentMutationKey(sessionId);
  const writing = useIsMutating({ mutationKey: writeKey }) > 0;
  const sending = useIsMutating({ mutationKey: threadSendMutationKey(sessionId) }) > 0;
  const create = useMutation({
    mutationKey: writeKey,
    mutationFn: ({ owner, payload }: { owner: string; payload: ReviewCommentCreateInput }) =>
      client.reviewComment.create({ params: { id: owner }, payload }),
    // A new write clears the last publish error, so the card shows the newest error.
    onMutate: () => {
      publish.reset();
    },
    onSuccess: put,
    onSettled: (_comment, _error, { owner }) => settle(owner),
  });
  const quote = useMutation({
    mutationKey: writeKey,
    mutationFn: ({ owner, payload }: { owner: string; payload: ReviewCommentCreateInput }) =>
      createQuoteComment(client, owner, payload),
    // A new write clears the last publish error, so the card shows the newest error.
    onMutate: () => {
      publish.reset();
    },
    onSuccess: put,
    onSettled: (_comment, _error, { owner }) => settle(owner),
  });
  const change = useMutation({
    mutationKey: writeKey,
    mutationFn: async (next: CommentChange): Promise<ReviewComment | undefined> => {
      const address = { params: { id: next.comment.id } };
      if ("delete" in next) {
        await client.reviewComment.delete(address);
        return undefined;
      }
      return client.reviewComment.update({ ...address, payload: next.update });
    },
    onMutate: () => {
      publish.reset();
    },
    onSuccess: (changed, next) => {
      if (changed !== undefined) {
        put(changed);
        return;
      }
      queryClient.setQueryData(
        reviewCommentsQuery(client, next.comment.sessionId).queryKey,
        (comments) => comments?.filter((each) => each.id !== next.comment.id),
      );
    },
    onSettled: (_changed, _error, next) => settle(next.comment.sessionId),
  });
  const publish = useMutation({
    mutationKey: writeKey,
    mutationFn: (comment: ReviewComment) =>
      client.reviewComment.publish({ params: { id: comment.id } }),
    onSuccess: (published) => {
      put(published);
      const { anchor } = published;
      if (anchor.kind !== "entityDiff") return;
      // Not waited for: a slow read of GitHub never holds Send, and the card's "On GitHub" link covers the gap.
      void readSourceAgain(queryClient, entityReviewThreadsQuery(client, anchor.entityId).queryKey);
    },
    onSettled: (_published, _error, comment) => settle(comment.sessionId),
  });
  const includeKept = useMutation({
    mutationKey: writeKey,
    mutationFn: async (owner: string): Promise<void> => {
      // A fresh read: a list marked stale would plan past the most a message
      // carries, and a read already on its way may have been asked before a
      // write, so it is cancelled rather than joined.
      const options = reviewCommentsQuery(client, owner);
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      const held = await queryClient.fetchQuery({ ...options, staleTime: 0 });
      const { add } = planIncludeKept(held);
      const { included, failed } = await includeKeptComments(client, add);
      for (const comment of included) put(comment);
      if (failed > 0) {
        throw new Error(`${String(failed)} of ${String(add.length)} comments could not be added.`);
      }
    },
    onMutate: () => {
      publish.reset();
    },
    onSettled: (_done, _error, owner) => settle(owner),
  });
  // The error is the latest call's: a call that starts clears the failure of another.
  const forgetOtherFailures = (own: { readonly reset: () => void }): void => {
    for (const each of [create, quote, change, includeKept])
      if (each !== own && each.isError) each.reset();
  };
  return {
    create: async (owner, payload) => {
      forgetOtherFailures(create);
      await create.mutateAsync({ owner, payload });
    },
    quote: async (owner, payload) => {
      forgetOtherFailures(quote);
      await quote.mutateAsync({ owner, payload });
    },
    change: (next) => {
      forgetOtherFailures(change);
      change.mutate(next);
    },
    includeKept: () => {
      // Read at the press, not at the last render: a send may have started since.
      if (
        queryClient.isMutating({ mutationKey: writeKey }) > 0 ||
        queryClient.isMutating({ mutationKey: threadSendMutationKey(sessionId) }) > 0
      ) {
        return;
      }
      forgetOtherFailures(includeKept);
      includeKept.mutate(sessionId);
    },
    edit: async (comment, body) => {
      forgetOtherFailures(change);
      await change.mutateAsync({ comment, update: { body } });
    },
    publish: (comment) => {
      publish.mutate(comment);
    },
    publishing: publish.isPending,
    publishError: publish.error,
    pending: writing || sending,
    error: [create, quote, change, includeKept].find((each) => each.isError)?.error ?? null,
  };
}
