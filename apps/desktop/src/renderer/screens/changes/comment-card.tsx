/**
 * A Review Comment in the Changes surface's margin, and the form a new one is
 * written in (spec 17 §Change views, Review Comments). Both sit under the
 * lines they are about, in the diff's annotation slots.
 */
import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage, readActorSessionId } from "@hercule/client-core";
import {
  canRetryPost,
  describeCommentRange,
  isOwnComment,
  isPublishable,
  planInclusionToggle,
} from "@hercule/client-core/changes";
import type { ReviewComment } from "@hercule/contract";
import { formatAccelerator, MENU_ACCELERATORS } from "../../../ipc/menu-accelerators";
import { buildHueStyle } from "../../faces";
import { CheckIcon } from "../../icons/check";
import { ExternalIcon } from "../../icons/external";
import { PlusIcon } from "../../icons/plus";
import { Excerpt } from "../review/excerpt";
import { usePostingAccount, useReviewCommentActions } from "../review/use-review-comments";
import { buildSenderLook, SenderChip, SenderChipPlaceholder } from "../session/sender-chip";
import { useSenderReading } from "../thread/use-sender-reading";
import { useStableCallback } from "../../app/use-stable-callback";
import { takeEscapeFirst } from "./draft-escape";
import { focusCard } from "./focus-card";

/** Keeps a press on a form's button from moving the focus, so the field never blurs before the press acts. */
const keepFocus = (event: { preventDefault: () => void }): void => {
  event.preventDefault();
};

/**
 * Returns whether `event` saves a form: ⌘↵, or ⌃↵ off a Mac, as the
 * composer's send.
 */
const isSaveKey = (event: KeyboardEvent): boolean =>
  event.key === "Enter" && (event.metaKey || event.ctrlKey);

/**
 * Handles Esc in a comment's form: it cancels the form and goes no further,
 * so the floating Thread Card and the maximized side pane keep theirs. A
 * form is the first thing Esc closes (spec 17 §Change views, Keys).
 */
const cancelOnEscape = (event: KeyboardEvent, onCancel: () => void): void => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  onCancel();
};

/** Renders who wrote a session's finding: the session's chip, in its hue. */
function FindingAuthor({ sessionId }: { readonly sessionId: string }): JSX.Element {
  const sender = useSenderReading(sessionId);
  return sender === "loading" ? (
    <SenderChipPlaceholder />
  ) : (
    <span className="changes-comment-author" style={buildHueStyle(buildSenderLook(sender).hue)}>
      <SenderChip sender={sender} />
    </span>
  );
}

/**
 * Renders the form a comment is written in, under the lines `place` names:
 * the field, then Cancel and the save button `saveLabel`. ⌘↵ saves too, and Esc cancels.
 * `onSave` is given the text, trimmed; while it runs, the form waits, and
 * when it fails, the form keeps the text and says why. `initial` fills the
 * field, for editing a comment the user wrote. While `waiting`, such as
 * while another write to the thread's comments runs, the form keeps its
 * text and does not save.
 */
export function CommentForm({
  place,
  initial,
  saveLabel,
  waiting,
  onSave,
  onCancel,
}: {
  readonly place: string;
  readonly initial?: string;
  readonly saveLabel: string;
  readonly waiting?: boolean;
  readonly onSave: (body: string) => Promise<void>;
  readonly onCancel: () => void;
}): JSX.Element {
  const { platform } = useRouteContext({ from: "/_connected" }).bridge;
  const [body, setBody] = useState(initial ?? "");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // Esc anywhere in the thread closes the form first, the focus in it or not (draft-escape.ts).
  const cancel = useStableCallback(onCancel);
  useEffect(() => takeEscapeFirst(cancel), [cancel]);
  useEffect(() => {
    const field = fieldRef.current!;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  const empty = body.trim() === "";
  const save = (): void => {
    if (empty || saving || waiting === true) return;
    setSaving(true);
    setFailure(undefined);
    onSave(body.trim()).then(
      () => {
        setSaving(false);
      },
      (error: unknown) => {
        setSaving(false);
        setFailure(readErrorMessage(error));
      },
    );
  };
  return (
    <div
      className="changes-comment changes-comment--form"
      role="group"
      aria-label={place}
      // On the form too, for Esc while a menu is open, which the page-wide listener leaves alone.
      onKeyDown={(event) => {
        cancelOnEscape(event, onCancel);
      }}
    >
      <p className="changes-comment-head changes-form-place">Comment on {place}</p>
      <textarea
        ref={fieldRef}
        className="changes-form-field"
        rows={2}
        aria-label="Comment"
        placeholder="What should change here?"
        value={body}
        onChange={(event) => {
          setBody(event.target.value);
        }}
        onKeyDown={(event) => {
          if (!isSaveKey(event)) return;
          event.preventDefault();
          save();
        }}
      />
      {failure === undefined ? null : (
        <p className="changes-comment-error" role="alert">
          {failure}
        </p>
      )}
      <div className="changes-form-foot">
        <span className="changes-form-hint">
          {formatAccelerator(MENU_ACCELERATORS.send, platform)} saves it
        </span>
        <button
          type="button"
          className="btn btn--quiet btn--sm"
          onMouseDown={keepFocus}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn--accent btn--sm"
          aria-disabled={empty || saving || waiting === true || undefined}
          onMouseDown={keepFocus}
          onClick={save}
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );
}

/**
 * Renders one comment of the thread `sessionId` in the margin, as its state
 * asks:
 *
 * - `open`: a session's finding, or a comment the user wrote and keeps on
 *   the diff, or took off the next message. It offers Add to message, and Dismiss on a finding;
 * - `included`: it goes with the next message, and says "In next message",
 *   a press of which takes it out again;
 * - `sent`: muted, read only, "Sent".
 *
 * The user's own comment, not sent yet, can be edited and deleted; once
 * posted on GitHub it can be neither, since that would change only
 * Hercule's copy. One that can be posted offers "Post to GitHub as @login",
 * or says why no account can post it; a failed post says why, with "Retry
 * post" only when posting again can work (`canRetryPost`). With
 * `quoted`, as in the file's outdated strip, the card shows the lines the
 * comment quotes, which the diff no longer has. The card takes the focus
 * once drawn when `takeFocus` is true, and calls `onFocusTaken`; a and the
 * keys n and p act on the focused card (`ChangesSurface`).
 */
export function CommentCard({
  sessionId,
  comment,
  quoted,
  takeFocus,
  onFocusTaken,
}: {
  readonly sessionId: string;
  readonly comment: ReviewComment;
  readonly quoted: boolean;
  readonly takeFocus: boolean;
  readonly onFocusTaken: () => void;
}): JSX.Element {
  const actions = useReviewCommentActions(sessionId);
  const postingAccount = usePostingAccount(
    sessionId,
    comment.anchor.kind === "entityDiff" && isPublishable(comment)
      ? comment.anchor.entityId
      : undefined,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!takeFocus) return;
    if (cardRef.current !== null) focusCard(cardRef.current);
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);

  const own = isOwnComment(comment);
  const author = readActorSessionId(comment.createdBy);
  const { state } = comment;
  if (editing) {
    return (
      <CommentForm
        place={describeCommentRange(comment.anchor)}
        initial={comment.body}
        saveLabel="Save"
        onSave={async (body) => {
          await actions.edit(comment, body);
          setEditing(false);
        }}
        onCancel={() => {
          setEditing(false);
        }}
      />
    );
  }
  const busy = actions.pending || undefined;
  const { publication } = comment;
  const account = postingAccount;
  const failure = actions.publishError;
  // The act, in a row of its own under the body: posting, a retry that can
  // work, nothing after a failure only the user can fix, why no account can
  // post in its place (`refusal`, a note), else the act, waiting until the
  // account is known.
  let post: JSX.Element | null = null;
  let refusal: string | undefined;
  if (!isPublishable(comment)) {
    // Nothing to post.
  } else if (actions.publishing) {
    post = (
      <button type="button" className="btn btn--quiet btn--sm" aria-disabled>
        Posting…
      </button>
    );
  } else if (failure !== null) {
    post = canRetryPost(failure) ? (
      <button
        type="button"
        className="btn btn--quiet btn--sm"
        aria-disabled={busy}
        onClick={() => {
          if (!busy) actions.publish(comment);
        }}
      >
        Retry post
      </button>
    ) : null;
  } else if (account !== undefined && "refusal" in account) {
    refusal = account.refusal;
  } else {
    const waiting = actions.pending || account === undefined || undefined;
    post = (
      <button
        type="button"
        className="btn btn--quiet btn--sm"
        aria-disabled={waiting}
        onClick={() => {
          if (!waiting) actions.publish(comment);
        }}
      >
        {account === undefined ? "Post to GitHub" : `Post to GitHub as @${account.login}`}
      </button>
    );
  }
  return (
    <div
      ref={cardRef}
      className="changes-comment"
      data-state={state}
      data-comment-id={comment.id}
      tabIndex={-1}
      role="group"
      aria-label={own ? "Your comment" : "Finding"}
    >
      <div className="changes-comment-head">
        {author === undefined ? (
          <span className="changes-comment-you">You</span>
        ) : (
          <FindingAuthor sessionId={author} />
        )}
        {own ? null : <span className="changes-comment-kind">Finding</span>}
        <span className="changes-comment-gap" />
        {publication === undefined ? null : (
          <a
            className="btn btn--quiet btn--sm"
            href={publication.url}
            target="_blank"
            rel="noreferrer"
          >
            On GitHub
            <ExternalIcon size={12} />
          </a>
        )}
        {state === "sent" ? (
          <span className="changes-comment-tag">Sent</span>
        ) : (
          <button
            type="button"
            className={
              state === "included"
                ? "btn btn--sm changes-comment-add is-on"
                : "btn btn--sm changes-comment-add"
            }
            aria-pressed={state === "included"}
            aria-disabled={busy}
            title={state === "included" ? "Take it out of the next message" : undefined}
            onClick={() => {
              if (busy) return;
              actions.change({ comment, ...planInclusionToggle(comment) });
            }}
          >
            {state === "included" ? <CheckIcon size={12} /> : <PlusIcon size={12} />}
            {state === "included" ? "In next message" : "Add to message"}
          </button>
        )}
        {state === "open" && !own ? (
          <button
            type="button"
            className="btn btn--quiet btn--sm"
            aria-disabled={busy}
            onClick={() => {
              if (!busy) actions.change({ comment, update: { state: "dismissed" } });
            }}
          >
            Dismiss
          </button>
        ) : null}
        {own && state !== "sent" && publication === undefined ? (
          <>
            {comment.origin === undefined ? (
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                aria-disabled={busy}
                onClick={() => {
                  if (!busy) setEditing(true);
                }}
              >
                Edit
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              aria-disabled={busy}
              onClick={() => {
                if (!busy) actions.change({ comment, delete: true });
              }}
            >
              Delete
            </button>
          </>
        ) : null}
      </div>
      {quoted ? (
        <Excerpt
          excerpt={comment.anchor.excerpt}
          path={comment.anchor.path}
          firstLine={comment.anchor.startLine}
        />
      ) : null}
      <p className="review-body">{comment.body}</p>
      {refusal === undefined ? null : <p className="changes-comment-note">{refusal}</p>}
      {(actions.publishError ?? actions.error) === null ? null : (
        <p className="changes-comment-error" role="alert">
          {readErrorMessage(actions.publishError ?? actions.error)}
        </p>
      )}
      {post === null ? null : <div className="changes-comment-foot">{post}</div>}
    </div>
  );
}
