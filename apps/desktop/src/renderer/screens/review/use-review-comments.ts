/**
 * A thread's Review Comments as the app reads and changes them (spec 17
 * §Change views, Review Comments): the Changes margin, the composer's chips,
 * the queued inputs and the Thread Card all read the same live list.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { putReviewComment } from "@hercule/client-core/changes";
import type {
  ReviewComment,
  ReviewCommentAnchor,
  ReviewCommentCreateInput,
  ReviewCommentUpdateInput,
} from "@hercule/contract";
import { reviewCommentsQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";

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

/** One change to a comment: its new fields, or its deletion. */
type CommentChange =
  | { readonly comment: ReviewComment; readonly update: ReviewCommentUpdateInput }
  | { readonly comment: ReviewComment; readonly delete: true };

/** What a caller can do to the comments of one thread, with the state of its last call. */
export interface ReviewCommentActions {
  /**
   * Writes the user's comment `body` on the lines of `anchor` for the thread
   * `sessionId`, which goes with its next message. Resolves once it is saved;
   * rejects with why not.
   */
  readonly create: (sessionId: string, anchor: ReviewCommentAnchor, body: string) => Promise<void>;
  /**
   * Writes a comment that quotes an outside review thread, `input` with its
   * `origin` (`buildThreadCommentInput`), for the thread `sessionId`, in its
   * next message. When the thread already has an active comment quoting it,
   * the controller answers with that comment, which is then included.
   */
  readonly quote: (sessionId: string, input: ReviewCommentCreateInput) => void;
  /**
   * Quotes several outside review threads at once, `inputs` one by one in
   * order, as `quote` quotes one. A failure stops at that thread; those
   * before it stay in the next message.
   */
  readonly quoteAll: (sessionId: string, inputs: readonly ReviewCommentCreateInput[]) => void;
  /** Changes a comment's state or text, or deletes it. */
  readonly change: (change: CommentChange) => void;
  /** Gives the user's `comment` the text `body`. Resolves once it is saved; rejects with why not. */
  readonly edit: (comment: ReviewComment, body: string) => Promise<void>;
  /** Whether a call runs, so the caller's buttons wait. */
  readonly pending: boolean;
  /** Why the last call failed, or null. */
  readonly error: Error | null;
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
 * The user's comment is created `included`. When the controller answers with
 * a comment that is `open`, such as an active comment on the same outside
 * thread, it is included, so what the user wrote or quoted goes with the
 * message.
 */
export function useReviewCommentActions(sessionId: string): ReviewCommentActions {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const listKey = (owner: string) => reviewCommentsQuery(client, owner).queryKey;
  const put = (comment: ReviewComment): void => {
    queryClient.setQueryData(listKey(comment.sessionId), (comments) =>
      comments === undefined ? undefined : putReviewComment(comments, comment),
    );
  };
  /**
   * Reads the thread's list again; the write that settles waits for the read.
   * A read on its way is cancelled first: Query sends a new read in its place
   * only when the list holds data, so the first read of a list, sent before
   * the write, would otherwise answer for it, without the write.
   */
  const settle = async (owner: string): Promise<void> => {
    await queryClient.cancelQueries({ queryKey: listKey(owner) });
    await queryClient.invalidateQueries({ queryKey: listKey(owner) });
  };
  /**
   * Creates the user's comment `payload` for the thread `owner`, and
   * includes it when the controller answers with an open one, such as the
   * active comment that already quotes the same outside thread.
   */
  const createIncluded = async (
    owner: string,
    payload: ReviewCommentCreateInput,
  ): Promise<ReviewComment> => {
    const created = await client.reviewComment.create({ params: { id: owner }, payload });
    return created.state === "open"
      ? client.reviewComment.update({ params: { id: created.id }, payload: { state: "included" } })
      : created;
  };
  const create = useMutation({
    mutationKey: reviewCommentMutationKey(sessionId),
    mutationFn: ({ owner, payload }: { owner: string; payload: ReviewCommentCreateInput }) =>
      createIncluded(owner, payload),
    onSuccess: put,
    onSettled: (_comment, _error, { owner }) => settle(owner),
  });
  const createMany = useMutation({
    mutationKey: reviewCommentMutationKey(sessionId),
    mutationFn: async ({
      owner,
      payloads,
    }: {
      owner: string;
      payloads: readonly ReviewCommentCreateInput[];
    }) => {
      for (const payload of payloads) put(await createIncluded(owner, payload));
    },
    onSettled: (_done, _error, { owner }) => settle(owner),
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
      queryClient.setQueryData(listKey(next.comment.sessionId), (comments) =>
        comments?.filter((each) => each.id !== next.comment.id),
      );
    },
    onSettled: (_changed, _error, next) => settle(next.comment.sessionId),
  });
  return {
    create: async (owner, anchor, body) => {
      await create.mutateAsync({ owner, payload: { anchor, body } });
    },
    quote: (owner, payload) => {
      create.mutate({ owner, payload });
    },
    quoteAll: (owner, payloads) => {
      createMany.mutate({ owner, payloads });
    },
    change: (next) => {
      change.mutate(next);
    },
    edit: async (comment, body) => {
      await change.mutateAsync({ comment, update: { body } });
    },
    pending: create.isPending || createMany.isPending || change.isPending,
    error: create.error ?? createMany.error ?? change.error,
  };
}
