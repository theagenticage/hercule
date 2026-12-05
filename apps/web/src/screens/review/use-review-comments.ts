/**
 * A thread's Review Comments as the web app reads and changes them (spec 14
 * §Change views on the thread surface): the Changes margin, the composer's
 * chips and the queued inputs all read the same live list.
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
  createQuoteComment,
  listIncludedComments,
  putReviewComment,
} from "@hercule/client-core/changes";
import type {
  ReviewComment,
  ReviewCommentCreateInput,
  ReviewCommentUpdateInput,
} from "@hercule/contract";
import { reviewCommentsQuery } from "../../app/screen-queries";
import { useDocumentVisible } from "../use-document-visible";

/** What a thread holds before its comments are read. */
const NO_COMMENTS: readonly ReviewComment[] = [];

/**
 * Returns the Review Comments of the thread `sessionId` the app draws (open,
 * included and sent), oldest first, and none until they are read. A
 * `reviewComment` push reads them again; while the page cannot be seen, it
 * draws nothing (`subscribed`).
 */
export function useReviewComments(sessionId: string): readonly ReviewComment[] {
  const { client } = useRouteContext({ from: "/_shell" });
  const visible = useDocumentVisible();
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

/** What the composer knows of the thread's comments the next message carries. */
export interface NextMessageComments {
  /** The comments included in the next message (`listIncludedComments`); none until they are read. */
  readonly included: readonly ReviewComment[];
  /** Whether a write to the thread's comments runs, which Send waits for. */
  readonly writing: boolean;
  /**
   * Whether the thread's comments have been read, so `included` is the list
   * as the controller has it, not an empty list that stands in for one not
   * read yet. Send waits for it. Always true for a draft.
   */
  readonly read: boolean;
  /** Why the last read of the comments failed, or null. */
  readonly failure: Error | null;
  /** Reads the comments again, after a failure. */
  readonly retry: () => void;
}

/**
 * Returns what the composer of the thread `sessionId` sends with its next
 * message (`NextMessageComments`). A draft, with no session (`sessionId`
 * null), reads nothing and carries none.
 */
export function useNextMessageComments(sessionId: string | null): NextMessageComments {
  const { client } = useRouteContext({ from: "/_shell" });
  const visible = useDocumentVisible();
  const comments = useQuery({
    ...reviewCommentsQuery(client, sessionId ?? ""),
    select: listIncludedComments,
    enabled: sessionId !== null,
    subscribed: visible,
  });
  const writing = useIsMutating({ mutationKey: reviewCommentMutationKey(sessionId ?? "") }) > 0;
  return {
    included: comments.data ?? NO_COMMENTS,
    writing: sessionId !== null && writing,
    read: sessionId === null || comments.data !== undefined,
    failure: sessionId === null ? null : comments.error,
    retry: () => {
      void comments.refetch();
    },
  };
}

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

/** One change to a comment: its new fields, or its deletion. */
export type CommentChange =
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
   * includes it in the next message, as adding an outside review thread to
   * the message does. Resolves once it is saved; rejects with why not.
   */
  readonly createIncluded: (sessionId: string, payload: ReviewCommentCreateInput) => Promise<void>;
  /** Changes a comment's state or text, or deletes it. */
  readonly change: (change: CommentChange) => void;
  /** Gives the user's `comment` the text `body`. Resolves once it is saved; rejects with why not. */
  readonly edit: (comment: ReviewComment, body: string) => Promise<void>;
  /**
   * Whether any write to the thread's comments runs, this caller's or
   * another's: the caller's buttons wait, so no two writes can include more
   * than one message carries.
   */
  readonly pending: boolean;
  /** Why the last call failed, or null. */
  readonly error: Error | null;
}

/**
 * Returns the actions on the comments of the thread `sessionId`. Each answer
 * of the controller is written into the list of the thread the write was
 * for, the comment's own session, never the thread shown when it answers, so
 * a card or a chip changes without waiting for the push that follows. An
 * answer older than what the list holds, or one that would undo `sent`,
 * changes nothing (`putReviewComment`). When a write settles, its thread's
 * list is read again, and the write ends only once that read has answered,
 * so the composer's Send, which waits for every write of the thread, opens
 * on the list as the controller has it. A read already on its way when a
 * write settles, the list's first read included, is cancelled and sent
 * again, so the list never ends on a read older than the last write.
 *
 * The user's comment is created `open`, kept on the diff. `createIncluded`
 * is the act of adding to the message: it includes the comment, also when the
 * controller answers with an `open` one that already quotes the same thread
 * (`createQuoteComment`).
 */
export function useReviewCommentActions(sessionId: string): ReviewCommentActions {
  const { client } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();
  const put = (comment: ReviewComment): void => {
    putIntoComments(queryClient, client, comment);
  };
  const settle = (owner: string): Promise<void> => settleComments(queryClient, client, owner);
  const writing = useIsMutating({ mutationKey: reviewCommentMutationKey(sessionId) }) > 0;
  const create = useMutation({
    mutationKey: reviewCommentMutationKey(sessionId),
    mutationFn: ({
      owner,
      payload,
      include,
    }: {
      owner: string;
      payload: ReviewCommentCreateInput;
      include: boolean;
    }) =>
      include
        ? createQuoteComment(client, owner, payload)
        : client.reviewComment.create({ params: { id: owner }, payload }),
    onSuccess: put,
    onSettled: (_comment, _error, { owner }) => settle(owner),
  });
  const change = useMutation({
    mutationKey: reviewCommentMutationKey(sessionId),
    mutationFn: async (next: CommentChange): Promise<ReviewComment | undefined> => {
      const address = { params: { id: next.comment.id } };
      if ("delete" in next) {
        await client.reviewComment.delete(address);
        return undefined;
      }
      return client.reviewComment.update({ ...address, payload: next.update });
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
  return {
    create: async (owner, payload) => {
      await create.mutateAsync({ owner, payload, include: false });
    },
    createIncluded: async (owner, payload) => {
      await create.mutateAsync({ owner, payload, include: true });
    },
    change: (next) => {
      change.mutate(next);
    },
    edit: async (comment, body) => {
      await change.mutateAsync({ comment, update: { body } });
    },
    pending: writing,
    error: create.error ?? change.error,
  };
}
