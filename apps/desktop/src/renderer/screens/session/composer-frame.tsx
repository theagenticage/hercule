import { useRef, type FocusEvent, type JSX, type ReactNode, type Ref } from "react";
import { PREVIOUS_QUESTION_LABEL, type ShelfItem, type ShelfModel } from "@hercule/client-core";
import { IMAGE_MIME_TYPES } from "@hercule/contract";
import { MicIcon } from "../../icons/mic";
import { PlusIcon } from "../../icons/plus";
import { SendIcon } from "../../icons/send";
import { StopIcon } from "../../icons/stop";
import { AttachmentShelf } from "../attachments/attachment-shelf";
import { useFileDrop } from "../attachments/use-file-drop";
import { REQUEST_PAGER_CLASS } from "./request-pager";
import { MessageField, type ComposerSkills } from "./message-field";
import "./composer.css";

/**
 * Checks that `element` is on one of the two lines the shrunk composer keeps
 * of a Request: `dock-mini` or the Request pager line.
 */
const isOnRequestLines = (element: Element): boolean =>
  element.closest(`.dock-mini, .${REQUEST_PAGER_CLASS}`) !== null;

/**
 * Checks that a click on `target` leaves the shrunk composer shrunk: it is
 * on one of `dock-mini`'s answers, or anywhere on the Request pager line. A
 * click on the rest of `dock-mini`, such as its question, expands the
 * composer like a click anywhere else.
 */
const keepsComposerShrunk = (target: EventTarget): boolean =>
  target instanceof Element &&
  target.closest(`.dock-mini button, .${REQUEST_PAGER_CLASS}`) !== null;

/**
 * What a composer that takes images adds to its card:
 *
 * - `shelf`, drawn above the message field: the attached images, each tile
 *   marked for `model`, see `AttachmentShelf`;
 * - `onRemove` and `onRetry`, called with an image's key when the user
 *   removes it or retries its upload;
 * - `attachBlockedReason`, when not `null`, draws Attach as off, with the
 *   reason as its tooltip, such as a model that takes no images;
 * - `onFiles`, called with the files the user picked with Attach, pasted
 *   into the field or dropped on the card. Pasted and dropped files reach it
 *   even while Attach is off, so the caller can say why it refuses them
 *   rather than drop them without a word.
 */
export interface ComposerAttachments {
  readonly shelf: readonly ShelfItem[];
  readonly model: ShelfModel;
  readonly onRemove: (key: string) => void;
  readonly onRetry: (key: string) => void;
  readonly attachBlockedReason: string | null;
  readonly onFiles: (files: readonly File[]) => void;
}

/**
 * What the `+` menu's "Attach an image" row needs: whether the row is off,
 * its tooltip (the reason it is off, or "Attach images"), and what a press
 * does, which opens the file picker.
 */
export interface PlusAttach {
  readonly off: boolean;
  readonly title: string;
  readonly onAttach: () => void;
}

/**
 * Renders what `render` returns for `attach`. The card calls `render` here
 * rather than in its own body, because `attach.onAttach` reads the file
 * input's ref, which a render must not hand to a function call.
 */
function PlusSlot({
  render,
  attach,
}: {
  readonly render: (attach: PlusAttach) => ReactNode;
  readonly attach: PlusAttach;
}): ReactNode {
  return render(attach);
}

/** The types the file picker offers: the image types the controller takes. */
const PICKER_ACCEPT = IMAGE_MIME_TYPES.join(",");

/**
 * The step controls that take Send's place while the composer answers an
 * agent's question: Previous, from the second question on, and the step
 * button, which shows the next question or sends the answers.
 *
 * - `label` is the step button's label, "Next" or "Send answers".
 * - `showsPrevious` draws Previous. `canGoBack` draws it as off when the
 *   answers are already sent.
 * - `ready` draws the step button as off, such as while the shown question is
 *   unanswered. The callbacks are called whether or not the button is off,
 *   so the caller decides, as with `onSend`.
 */
export interface ComposerStep {
  readonly label: string;
  /** Label for the secondary button; defaults to `PREVIOUS_QUESTION_LABEL`. */
  readonly previousLabel?: string | undefined;
  readonly showsPrevious: boolean;
  readonly canGoBack: boolean;
  readonly ready: boolean;
  readonly onPrevious: () => void;
  readonly onStep: () => void;
}

/** Stop, drawn in Send's place while a turn runs. */
export interface ComposerStop {
  /** True while a Stop is on its way, which draws Stop as off. */
  readonly stopping: boolean;
  readonly onStop: () => void;
}

/**
 * Renders a composer's card, the Bureau book's `.composer-card`: the message
 * field, then a row with Attach, `start`, `note` in the space between, `end`,
 * Dictate, and Send, or Stop while `stop` is given. `error`, when not `null`,
 * is the line under the row. The row and the error sit in a `.fold`, which a
 * shrunk `ComposerFrame` hides.
 *
 * The card holds no state of the message. It shows `text`, and hands each
 * change to `onTextChange`. ⏎ in the field calls `onSend`, and ⇧⏎ starts a
 * new line. `onSend` is called whether or not `canSend` holds, so the caller
 * decides; `canSend` only draws Send as off. A `readOnly` field takes no
 * text.
 *
 * `error` is drawn in the app's error colour, on one line, and announced;
 * `notice`, shown only when there is no `error`, is a quiet line, such as why
 * Send is off.
 *
 * With `step`, Send gives way to the step controls and Stop, when given,
 * stays at the row's end beside them: the composer is answering a question
 * (see `ComposerStep`). Nothing else in the row moves. The caller makes the
 * field a plain-text one by leaving out `skills`, and keeps images out by
 * passing `attachments` with an empty `shelf` and an `attachBlockedReason`.
 *
 * `historyKey`, `onFieldBlur` and `onComposingChange` are the message field's
 * own, see `MessageField`: `historyKey` names what `text` is, `onFieldBlur`
 * is called when the field (not the card) loses the focus, and
 * `onComposingChange` tells when an IME composition starts and ends.
 *
 * With `skills`, the message field offers the thread's skills (see
 * `MessageField`), and its list opens against the top edge of this card.
 *
 * With `attachments`, Attach opens the file picker, and images can be pasted
 * into the field or dropped on the card (see `ComposerAttachments`). Without
 * it, and on a `readOnly` field, Attach does nothing and carries
 * `aria-disabled`. Dictate is drawn but does nothing yet.
 *
 * With `renderPlus`, the thread's composers draw a menu in the `+`'s place
 * (see `PlusMenu`) and Attach becomes one of its rows. `renderPlus` receives
 * what that row needs. Without it, the `+` is the Attach button itself, as the
 * assistant's Conversation draws it.
 */
export function ComposerCard({
  text,
  onTextChange,
  placeholder,
  readOnly,
  canSend,
  onSend,
  stop,
  error,
  notice,
  attachments,
  aboveField,
  replaceMessageRef,
  start,
  note,
  end,
  fieldRef,
  fieldId,
  autoFocus,
  skills,
  step,
  historyKey,
  onFieldBlur,
  onComposingChange,
  onEscape,
  onArrowUpWhenEmpty,
  editing,
  sendTitle,
  renderPlus,
}: {
  readonly text: string;
  readonly onTextChange: (text: string) => void;
  readonly placeholder: string;
  readonly readOnly: boolean;
  readonly canSend: boolean;
  readonly onSend: () => void;
  /** Given while a turn runs, which draws Stop in Send's place. */
  readonly stop?: ComposerStop | undefined;
  readonly error: string | null;
  /** A quiet line under the row, shown when there is no `error`. */
  readonly notice?: string | null;
  /** Given when the composer takes images. */
  readonly attachments?: ComposerAttachments | undefined;
  /**
   * Content drawn inside the card above the message field, and above the
   * shelf of images: a caller's row of chips. It has the shelf's spacing
   * around it and draws nothing of its own.
   */
  readonly aboveField?: ReactNode;
  /** Receives the function that replaces the message as one undoable edit, see `MessageField`. */
  readonly replaceMessageRef?: Ref<(text: string) => void> | undefined;
  /** The controls after Attach. */
  readonly start?: ReactNode;
  /** The text that fills the space between `start` and `end`, so no control moves when it shows. */
  readonly note?: ReactNode;
  /** The controls before Dictate. */
  readonly end?: ReactNode;
  readonly fieldRef: Ref<HTMLElement>;
  /** The message field's `id`, for a caller that finds the field by it. */
  readonly fieldId?: string | undefined;
  /** Whether the message field takes the focus when the card mounts. */
  readonly autoFocus?: boolean;
  /** Given when the message field handles Skill References, see `MessageField`. */
  readonly skills?: ComposerSkills | undefined;
  /** Given while the composer answers a question: replaces Send. */
  readonly step?: ComposerStep | undefined;
  readonly historyKey?: string | undefined;
  readonly onFieldBlur?: (() => void) | undefined;
  readonly onComposingChange?: ((composing: boolean) => void) | undefined;
  readonly onEscape?: (() => void) | undefined;
  readonly onArrowUpWhenEmpty?: (() => void) | undefined;
  /** Draws the card's editing rim while editing a queued message. */
  readonly editing?: boolean | undefined;
  /** The tooltip of Send, which names what sending does. */
  readonly sendTitle?: string;
  /** Draws the menu that replaces the Attach button, see above. */
  readonly renderPlus?: ((attach: PlusAttach) => ReactNode) | undefined;
}): JSX.Element {
  const pickerRef = useRef<HTMLInputElement>(null);
  // A read-only field takes no images either.
  const taking = readOnly ? undefined : attachments;
  const { dragging, handlers } = useFileDrop(taking !== undefined, (files) => {
    taking?.onFiles(files);
  });
  const attachOff = taking === undefined || taking.attachBlockedReason !== null;
  const attachTitle =
    taking === undefined ? "Attach" : (taking.attachBlockedReason ?? "Attach images");
  const openPicker = (): void => {
    if (!attachOff) pickerRef.current?.click();
  };
  return (
    <div
      className={editing ? "composer-card composer-card--editing" : "composer-card"}
      {...handlers}
    >
      {aboveField === undefined || aboveField === null ? null : (
        <div className="fold composer-above-field">{aboveField}</div>
      )}
      {taking === undefined ? null : (
        <div className="fold">
          <AttachmentShelf
            shelf={taking.shelf}
            model={taking.model}
            onRemove={taking.onRemove}
            onRetry={taking.onRetry}
          />
        </div>
      )}
      <MessageField
        ref={fieldRef}
        replaceMessageRef={replaceMessageRef}
        id={fieldId}
        text={text}
        onTextChange={onTextChange}
        placeholder={placeholder}
        readOnly={readOnly}
        onSend={onSend}
        onPasteFiles={taking?.onFiles}
        autoFocus={autoFocus}
        skills={skills}
        historyKey={historyKey}
        onBlur={onFieldBlur}
        onComposingChange={onComposingChange}
        onEscape={onEscape}
        onArrowUpWhenEmpty={onArrowUpWhenEmpty}
      />
      {dragging ? <div className="drop-overlay">Drop images to attach</div> : null}
      <div className="fold">
        <div className="composer-row">
          {renderPlus === undefined ? (
            <button
              type="button"
              className={
                taking === undefined || taking.attachBlockedReason === null
                  ? "icon-btn"
                  : "icon-btn icon-btn--blocked"
              }
              title={attachTitle}
              aria-label="Attach"
              aria-disabled={attachOff || undefined}
              onClick={openPicker}
            >
              <PlusIcon />
            </button>
          ) : (
            <PlusSlot
              render={renderPlus}
              attach={{ off: attachOff, title: attachTitle, onAttach: openPicker }}
            />
          )}
          {taking === undefined ? null : (
            <input
              ref={pickerRef}
              type="file"
              multiple
              accept={PICKER_ACCEPT}
              hidden
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                // Cleared, so picking the same file again fires `change`.
                event.target.value = "";
                if (files.length > 0) taking.onFiles(files);
              }}
            />
          )}
          {start}
          <span className="spacer composer-note">{note}</span>
          {end}
          <button type="button" className="icon-btn" title="Dictate" aria-disabled="true">
            <MicIcon />
          </button>
          {step === undefined ? null : (
            <span className="composer-step">
              {step.showsPrevious ? (
                <button
                  type="button"
                  className="btn btn--quiet btn--sm"
                  aria-disabled={!step.canGoBack}
                  data-unready={!step.canGoBack || undefined}
                  onClick={step.onPrevious}
                >
                  {step.previousLabel ?? PREVIOUS_QUESTION_LABEL}
                </button>
              ) : null}
              {/* `aria-disabled` rather than `disabled`, so the button keeps the
                  focus when Next turns into Send answers. */}
              <button
                type="button"
                className="btn btn--accent btn--sm"
                aria-disabled={!step.ready}
                data-unready={!step.ready || undefined}
                onClick={step.onStep}
              >
                {step.label}
              </button>
            </span>
          )}
          {stop !== undefined ? (
            <button
              type="button"
              className="stop"
              title="Stop"
              aria-disabled={stop.stopping || undefined}
              onClick={stop.onStop}
            >
              <StopIcon size={14} />
            </button>
          ) : step === undefined ? (
            <button
              type="button"
              className={canSend ? "send" : "send send--off"}
              title={sendTitle ?? "Send"}
              aria-disabled={!canSend || undefined}
              onClick={onSend}
            >
              <SendIcon />
            </button>
          ) : null}
        </div>
        {error !== null ? (
          <p className="composer-error" role="alert" title={error}>
            {error}
          </p>
        ) : notice !== undefined && notice !== null ? (
          <p className="composer-error composer-notice">{notice}</p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Renders a composer floating over the bottom of a session's messages, as
 * the Bureau book's `.composer-wrap` draws it. The thread's composer and an
 * assistant's Conversation draw it. From top to bottom:
 *
 * - `above`, such as the tally pill, the queued inputs and the Request dock;
 * - the card, see `ComposerCard`, which takes the frame's props of the same
 *   names, and draws Stop in place of Send while `stop` is given;
 * - `below`, such as the thread's lip.
 *
 * The frame's own props:
 *
 * - `shrunk` draws the composer as the book's `.is-scrolled`: narrower, one
 *   line high, with only the field, the Request's pager line and its
 *   one-line `dock-mini` left. The screen decides it.
 * - `onFocusChange` is called with whether the focus is in the composer,
 *   which keeps the composer expanded. Focus on `dock-mini` or the pager line
 *   keeps the size the composer has.
 * - `scrollMessagesToBottom` is called when a click on the shrunk composer
 *   expands it.
 * - `ref` receives the stack of `above`, the card and `below`, whose height
 *   is what the composer covers of the messages, less the 18px the stack
 *   sits above the pane's bottom edge.
 * - `error` is the line under the row, when the last send or Stop failed.
 * - `notice`, `attachments`, `skills`, `step`, `historyKey`, `fieldId`, `onFieldBlur`,
 *   `onComposingChange`, `renderPlus` and `aboveField` are the card's, see
 *   `ComposerCard`.
 *   While the card's skill list is open, the stack above the card is hidden
 *   (see composer.css), so the list does not cover half of it.
 */
export function ComposerFrame({
  text,
  onTextChange,
  placeholder,
  readOnly,
  canSend,
  onSend,
  stop,
  error,
  notice,
  attachments,
  skills,
  step,
  historyKey,
  fieldId,
  onFieldBlur,
  onComposingChange,
  onEscape,
  onArrowUpWhenEmpty,
  editing,
  renderPlus,
  start,
  note,
  end,
  aboveField,
  above,
  below,
  shrunk,
  onFocusChange,
  scrollMessagesToBottom,
  ref,
}: {
  readonly text: string;
  readonly onTextChange: (text: string) => void;
  readonly placeholder: string;
  readonly readOnly: boolean;
  readonly canSend: boolean;
  readonly onSend: () => void;
  readonly stop?: ComposerStop | undefined;
  readonly error: string | null;
  readonly notice?: string | null;
  readonly attachments?: ComposerAttachments | undefined;
  readonly skills?: ComposerSkills | undefined;
  readonly step?: ComposerStep | undefined;
  readonly historyKey?: string | undefined;
  readonly fieldId?: string | undefined;
  readonly onFieldBlur?: (() => void) | undefined;
  readonly onComposingChange?: ((composing: boolean) => void) | undefined;
  readonly onEscape?: (() => void) | undefined;
  readonly onArrowUpWhenEmpty?: (() => void) | undefined;
  readonly editing?: boolean | undefined;
  readonly renderPlus?: ((attach: PlusAttach) => ReactNode) | undefined;
  /** The controls after Attach. */
  readonly start?: ReactNode;
  /** The text that fills the space between `start` and `end`, so no control moves when it shows. */
  readonly note?: ReactNode;
  /** The controls before Dictate. */
  readonly end?: ReactNode;
  /** The card's row of chips above the message field, see `ComposerCard`. */
  readonly aboveField?: ReactNode;
  readonly above?: ReactNode;
  readonly below?: ReactNode;
  readonly shrunk: boolean;
  readonly onFocusChange: (focused: boolean) => void;
  readonly scrollMessagesToBottom: () => void;
  readonly ref?: Ref<HTMLDivElement> | undefined;
}): JSX.Element {
  const fieldRef = useRef<HTMLElement>(null);
  // Whether the pointer went down on the shrunk composer, anywhere but on
  // `dock-mini`'s answers or the pager line. By the time the click arrives,
  // the focus it moved has already expanded the composer.
  const expandOnClickRef = useRef(false);

  // Focus inside the composer keeps it expanded. Focus on the Request lines
  // keeps the size the composer has instead, so a user who answers or pages a
  // Request from the shrunk composer keeps reading the transcript.
  const reportFocus = (event: FocusEvent<HTMLDivElement>, element: EventTarget | null): void => {
    onFocusChange(
      element instanceof Element &&
        event.currentTarget.contains(element) &&
        !(shrunk && isOnRequestLines(element)),
    );
  };

  return (
    <div className="composer-wrap">
      <div
        className={shrunk ? "composer is-scrolled" : "composer"}
        ref={ref}
        onFocus={(event) => {
          reportFocus(event, event.target);
        }}
        onBlur={(event) => {
          // The focused element also loses the focus when the window does,
          // and gets it back when the window returns. The composer keeps its
          // size in between.
          if (!document.hasFocus()) return;
          reportFocus(event, event.relatedTarget);
        }}
        onPointerDown={(event) => {
          expandOnClickRef.current = shrunk && !keepsComposerShrunk(event.target);
        }}
        onClick={() => {
          if (!expandOnClickRef.current) return;
          expandOnClickRef.current = false;
          fieldRef.current?.focus();
          scrollMessagesToBottom();
        }}
      >
        {above}
        <ComposerCard
          text={text}
          onTextChange={onTextChange}
          placeholder={placeholder}
          readOnly={readOnly}
          canSend={canSend}
          onSend={onSend}
          stop={stop}
          error={error}
          notice={notice ?? null}
          attachments={attachments}
          skills={skills}
          step={step}
          historyKey={historyKey}
          fieldId={fieldId}
          onFieldBlur={onFieldBlur}
          onComposingChange={onComposingChange}
          onEscape={onEscape}
          onArrowUpWhenEmpty={onArrowUpWhenEmpty}
          editing={editing}
          renderPlus={renderPlus}
          aboveField={aboveField}
          start={start}
          note={note}
          end={end}
          fieldRef={fieldRef}
        />
        {below}
      </div>
    </div>
  );
}
