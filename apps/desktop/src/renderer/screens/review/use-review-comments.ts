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

/** One change to a comment: its new fields, or its deletion. */
type CommentChange =
  | { readonly comment: ReviewComment; readonly update: ReviewCommentUpdateInput }
  | { readonly comment: ReviewComment; readonly delete: true };

/** What a caller can do to the comments of one thread, with the state of its last call. */
export interface ReviewCommentActions {
  /**
   * Writes the user's comment `body` on the lines of `anchor`, which goes
   * with the next message. Resolves once it is saved; rejects with why not.
   */
  readonly create: (anchor: ReviewCommentAnchor, body: string) => Promise<void>;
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
 * of the controller is written into the thread's list at once, so a card or
 * a chip changes without waiting for the push that follows.
 *
 * The user's comment is created `included`. When the controller answers with
 * a comment that is `open`, such as an active comment on the same outside
 * thread, it is included, so what the user wrote goes with the message.
 */
export function useReviewCommentActions(sessionId: string): ReviewCommentActions {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const put = (comment: ReviewComment): void => {
    queryClient.setQueryData(reviewCommentsQuery(client, sessionId).queryKey, (comments) =>
      comments === undefined ? undefined : putReviewComment(comments, comment),
    );
  };
  const create = useMutation({
    mutationFn: async ({ anchor, body }: { anchor: ReviewCommentAnchor; body: string }) => {
      const created = await client.reviewComment.create({
        params: { id: sessionId },
        payload: { anchor, body },
      });
      return created.state === "open"
        ? client.reviewComment.update({
            params: { id: created.id },
            payload: { state: "included" },
          })
        : created;
    },
    onSuccess: put,
  });
  const change = useMutation({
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
      queryClient.setQueryData(reviewCommentsQuery(client, sessionId).queryKey, (comments) =>
        comments?.filter((each) => each.id !== next.comment.id),
      );
    },
  });
  return {
    create: async (anchor, body) => {
      await create.mutateAsync({ anchor, body });
    },
    change: (next) => {
      change.mutate(next);
    },
    edit: async (comment, body) => {
      await change.mutateAsync({ comment, update: { body } });
    },
    pending: create.isPending || change.isPending,
    error: create.error ?? change.error,
  };
}
