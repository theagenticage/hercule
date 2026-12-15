/**
 * A Review Comment in the Changes surface's margin, and the form a new one is
 * written in (spec 14 §Change views on the thread surface). Both sit under
 * the lines they are about, in the diff's annotation slots, which are in the
 * page's own tree.
 */
import { useContext, useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { readActorSessionId, readErrorMessage } from "@hercule/client-core";
import {
  describeCommentRange,
  isOwnComment,
  planInclusionToggle,
} from "@hercule/client-core/changes";
import type { ReviewComment, ReviewCommentCreateInput } from "@hercule/contract";
import { Button, cn } from "@hercule/ui";
import { ActorLink } from "../actor-link";
import { Excerpt } from "../review/excerpt";
import { useReviewCommentActions } from "../review/use-review-comments";
import { describeSaveKey } from "../save-key";
import { useSenderReading } from "../thread/use-sender-reading";
import { useStableCallback } from "../use-stable-callback";
import { DiffHoldContext } from "./diff-hold";
import { takeEscapeFirst } from "./draft-escape";
import { focusCard } from "./focus-card";

/**
 * The box a card and a form share: the lit layer, a hairline and the card
 * radius. Its column sets its width, never its content (`contain-inline-size`):
 * in a split diff the widest thing a card cannot wrap, such as a long name or
 * a folded thread's one-line preview, would otherwise widen its column, and
 * the diff would grow wider than the pane.
 */
export const CARD =
  "mx-3 mt-1.5 mb-2 max-w-[640px] rounded-card border px-3 pt-2 pb-2.5 font-sans text-row leading-[1.45] whitespace-normal select-text contain-inline-size";

/** A card's and a form's buttons: a step quieter than a page's, so the comment's text leads. */
export const CARD_BUTTON = "shrink-0 px-1.5 text-meta";

/**
 * A card's top line: who wrote it on the left, its actions on the right. In a
 * narrow column, such as a side of a split diff, the actions that do not fit
 * beside the author wrap to the next line, still at the right, so nothing is
 * squeezed and the card never grows wider than its column.
 */
export const CARD_HEAD = "flex min-h-6 flex-wrap items-center justify-end gap-x-2 gap-y-0.5";

/**
 * Who wrote a card, first in its top line (`CARD_HEAD`): it grows into the
 * room the actions leave. "You" asks for its own width; a name asks for
 * `CARD_NAMED_AUTHOR`'s 9rem and truncates past what it gets, so in a card
 * of comfortable width the actions stay on its line, and in a narrow one the
 * name takes a line of its own rather than shrinking to nothing. The tags
 * after the name, such as "Finding" or "Resolved", wrap under it rather than
 * squeeze it.
 */
export const CARD_AUTHOR = "flex min-w-0 grow flex-wrap items-center gap-x-2 gap-y-0.5";

/** `CARD_AUTHOR` for a name, such as a session's or a reviewer's. */
export const CARD_NAMED_AUTHOR = cn(CARD_AUTHOR, "basis-36");

/**
 * The name in a `CARD_NAMED_AUTHOR`: it asks for 6rem beside its tags, grows
 * up to its own width, and truncates past what it gets, so the tags stay on
 * its line until even 6rem of name would not fit.
 */
export const CARD_NAME = "min-w-0 max-w-max grow basis-24";

/** Keeps a press on a form's button from moving the focus, so the field never blurs before the press acts. */
const keepFocus = (event: { preventDefault: () => void }): void => {
  event.preventDefault();
};

/** Returns whether `event` saves a form: ⌘↵, or Ctrl↵ off a Mac, as the composer's send. */
const isSaveKey = (event: KeyboardEvent): boolean =>
  event.key === "Enter" && (event.metaKey || event.ctrlKey);

/**
 * Handles Esc in a comment's form: it cancels the form and goes no further,
 * so the floating Thread Card and the maximized side pane keep theirs. A
 * form is the first thing Esc closes.
 */
const cancelOnEscape = (event: KeyboardEvent, onCancel: () => void): void => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  onCancel();
};

/** Renders who wrote a session's finding: the session, linked to its thread. */
function FindingAuthor({ sessionId }: { readonly sessionId: string }): JSX.Element {
  const sender = useSenderReading(sessionId);
  return (
    <span className={cn(CARD_NAME, "flex text-meta font-emph")}>
      {sender === "loading" ? (
        <span className="text-faint">…</span>
      ) : (
        <ActorLink actor={sender} plainClassName="text-ink" truncates />
      )}
    </span>
  );
}

/**
 * Renders the form a comment is written in, under the lines `place` names:
 * the field, then Cancel and the save button `saveLabel`. ⌘↵ (Ctrl↵ off a
 * Mac, as its hint says, `describeSaveKey`) saves too, and
 * Esc cancels, wherever the focus is (`takeEscapeFirst`). `onSave` is given the
 * text, trimmed; while it runs, the form waits, and when it fails, the form
 * keeps the text and says why. `initial` fills the field, for editing a
 * comment the user wrote. While `waiting`, such as while another write to the
 * thread's comments runs, the form keeps its text and does not save.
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
  const [body, setBody] = useState(initial ?? "");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // Esc anywhere in the page closes the form first, the focus in it or not (draft-escape.ts).
  const cancel = useStableCallback(onCancel);
  useEffect(() => takeEscapeFirst(cancel), [cancel]);
  // Its diff stays drawn while it is open, wherever the list scrolls, so its text is kept.
  const holdDiff = useContext(DiffHoldContext);
  useEffect(() => holdDiff?.(), [holdDiff]);
  useEffect(() => {
    const field = fieldRef.current!;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  const empty = body.trim() === "";
  const blocked = empty || saving || waiting === true;
  const save = (): void => {
    if (blocked) return;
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
      role="group"
      aria-label={place}
      // On the form too, for Esc while a menu is open, which the page-wide listener leaves alone.
      onKeyDown={(event) => {
        cancelOnEscape(event, onCancel);
      }}
      className={cn(CARD, "border-line bg-raised text-ink shadow-card")}
    >
      <p className="flex min-h-6 flex-wrap items-center gap-x-1 text-meta text-muted">
        <span className="font-emph">Comment on</span>
        <span className="font-mono text-fine">{place}</span>
      </p>
      <textarea
        ref={fieldRef}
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
        className="mt-1 mb-2 block w-full resize-y rounded-control border border-line bg-surface px-2.5 py-1.5 text-row leading-[1.45] text-ink placeholder:text-faint focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
      />
      {failure === undefined ? null : (
        <p role="alert" className="mb-2 text-fine text-fail">
          {failure}
        </p>
      )}
      {/* In a narrow column the buttons drop under the hint together, as a card's actions do. */}
      <div className="flex flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
        <span className="mr-auto text-fine whitespace-nowrap text-faint">
          {describeSaveKey()} saves it
        </span>
        <span className="flex gap-1.5">
          <Button
            variant="quiet"
            onMouseDown={keepFocus}
            onClick={onCancel}
            className={CARD_BUTTON}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            aria-disabled={blocked || undefined}
            onMouseDown={keepFocus}
            onClick={save}
            className={CARD_BUTTON}
          >
            {saveLabel}
          </Button>
        </span>
      </div>
    </div>
  );
}

/**
 * Renders the form a new comment of the thread `owner` is written in, under
 * the lines `place` names. Saving builds the comment from the text with
 * `buildPayload`, which throws to say why it cannot, creates it for `owner`,
 * and calls `onSaved`. It is the only place a file's diff holds the actions
 * on the thread's comments, so a file with no form open subscribes to none
 * of their writes, and a list of 500 files draws nothing again when one runs.
 */
export function DraftCommentForm({
  owner,
  place,
  buildPayload,
  onSaved,
  onCancel,
}: {
  readonly owner: string;
  readonly place: string;
  readonly buildPayload: (body: string) => ReviewCommentCreateInput;
  readonly onSaved: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const actions = useReviewCommentActions(owner);
  return (
    <CommentForm
      place={place}
      saveLabel="Comment"
      waiting={actions.pending}
      onSave={async (body) => {
        await actions.create(owner, buildPayload(body));
        onSaved();
      }}
      onCancel={onCancel}
    />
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
 * - `sent`: quiet, read only, "Sent".
 *
 * The user's own comment, not sent yet, can be edited and deleted; once
 * posted on GitHub it can be neither, since that would change only
 * Hercule's copy. With `quoted`, as in the outdated strip, the card shows the lines the comment
 * quotes, which the diff no longer has. The card takes the focus once drawn
 * when `takeFocus` is true, and calls `onFocusTaken`; a and the keys n and p
 * act on the focused card (`ChangesSurface`). While any write to the
 * thread's comments runs, its actions wait.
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
        waiting={actions.pending}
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
  return (
    <div
      ref={cardRef}
      data-state={state}
      data-comment-id={comment.id}
      tabIndex={-1}
      role="group"
      aria-label={own ? "Your comment" : "Finding"}
      className={cn(
        CARD,
        // Clear of the file's sticky 36px header when brought into view (focus-card.ts).
        "scroll-mt-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-live",
        state === "sent"
          ? "border-line-soft bg-surface text-muted"
          : "border-line bg-raised text-ink shadow-card",
      )}
    >
      <div className={CARD_HEAD}>
        <span className={author === undefined ? CARD_AUTHOR : CARD_NAMED_AUTHOR}>
          {author === undefined ? (
            <span className="text-meta font-emph">You</span>
          ) : (
            <FindingAuthor sessionId={author} />
          )}
          {own ? null : <span className="shrink-0 text-meta text-faint">Finding</span>}
        </span>

        {state === "sent" ? (
          <span className="text-fine text-faint">Sent</span>
        ) : (
          <Button
            variant={state === "included" ? "primary" : "quiet"}
            aria-pressed={state === "included"}
            aria-disabled={busy}
            title={state === "included" ? "Take it out of the next message" : undefined}
            onClick={() => {
              if (busy) return;
              actions.change({ comment, ...planInclusionToggle(comment) });
            }}
            className={CARD_BUTTON}
          >
            {state === "included" ? "✓ In next message" : "+ Add to message"}
          </Button>
        )}
        {state === "open" && !own ? (
          <Button
            variant="quiet"
            aria-disabled={busy}
            onClick={() => {
              if (!busy) actions.change({ comment, update: { state: "dismissed" } });
            }}
            className={CARD_BUTTON}
          >
            Dismiss
          </Button>
        ) : null}
        {own && state !== "sent" && comment.publication === undefined ? (
          // Edit and Delete wrap together, so neither is left on a line alone.
          <span className="flex gap-2">
            {comment.origin === undefined ? (
              <Button
                variant="quiet"
                aria-disabled={busy}
                onClick={() => {
                  if (!busy) setEditing(true);
                }}
                className={CARD_BUTTON}
              >
                Edit
              </Button>
            ) : null}
            <Button
              variant="quiet"
              aria-disabled={busy}
              onClick={() => {
                if (!busy) actions.change({ comment, delete: true });
              }}
              className={CARD_BUTTON}
            >
              Delete
            </Button>
          </span>
        ) : null}
      </div>
      {quoted ? (
        <Excerpt
          excerpt={comment.anchor.excerpt}
          path={comment.anchor.path}
          firstLine={comment.anchor.startLine}
        />
      ) : null}
      <p className="mt-1 wrap-break-word whitespace-pre-wrap">{comment.body}</p>
      {actions.error === null ? null : (
        <p role="alert" className="mt-1.5 text-fine text-fail">
          {readErrorMessage(actions.error)}
        </p>
      )}
    </div>
  );
}
