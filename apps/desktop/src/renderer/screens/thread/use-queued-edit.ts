/**
 * Holds and drives the active queued-input edit for a thread's composer.
 *
 * Entering edit mode pauses the input on the controller (`input.update` with
 * `paused: true`) before loading its text and carried images into the
 * composer, so a running turn that finishes mid-edit cannot flush the old
 * words. Saving writes the new words and images and releases the hold in one
 * `input.update` call; cancelling discards only newly uploaded images and
 * releases the hold (`paused: false`).
 *
 * The edit draft lives in a small per-session store beside the composer's
 * pending submissions, so switching to another thread and coming back resumes
 * the edit where the user left off, while the stashed Message Draft stays
 * untouched.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  addFilesToShelf,
  applyUploadOutcome,
  buildQueuedEditSavePayload,
  canEditQueuedInputs,
  canSaveQueuedEdit,
  createCarriedShelfItems,
  describeSendBlock,
  findExpiredShelfKeys,
  isQueuedInputGoneError,
  listUploadedAttachmentIds,
  markShelfItemsExpired,
  markShelfItemUploading,
  queryKeys,
  readErrorMessage,
  removeShelfItem,
  type ShelfItem,
  type ShelfModel,
} from "@hercule/client-core";
import { listCarriedCommentIds } from "@hercule/client-core/changes";
import type { Input, Session } from "@hercule/contract";
import { attachmentContentQuery } from "../../app/queries";
import type { ComposerAttachments, ComposerStep } from "../session/composer-frame";

/** One queued input currently open in the composer for editing. */
export interface QueuedEditDraft {
  readonly inputId: string;
  readonly originalText: string;
  readonly originalAttachmentIds: readonly string[];
  readonly text: string;
  readonly attachments: readonly ShelfItem[];
  readonly carriedCommentIds: readonly string[];
  readonly hasContext: boolean;
  readonly failure: string | null;
}

const drafts = new Map<string, QueuedEditDraft>();
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const readEditDraft = (sessionId: string): QueuedEditDraft | null => drafts.get(sessionId) ?? null;

const writeEditDraft = (sessionId: string, draft: QueuedEditDraft | null): void => {
  if (draft === null) drafts.delete(sessionId);
  else drafts.set(sessionId, draft);
  notify();
};

const updateEditDraft = (
  sessionId: string,
  change: (current: QueuedEditDraft) => QueuedEditDraft,
): void => {
  const current = drafts.get(sessionId);
  if (current === undefined) return;
  drafts.set(sessionId, change(current));
  notify();
};

/** Clears every stored queued edit draft. Used between tests. */
export const clearQueuedEdits = (): void => {
  if (drafts.size === 0) return;
  drafts.clear();
  notify();
};

/** What `useQueuedEdit` hands to `ThreadComposer` and `QueuedInputs`. */
export interface QueuedEditControl {
  /** The active edit draft, or `null` when the composer is not editing a queued input. */
  readonly active: QueuedEditDraft | null;
  /** The id of the input currently waiting on its pause call, or `null`. */
  readonly startingId: string | null;
  /** Why starting an edit failed on `startErrorInputId`, or `null`. */
  readonly startFailure: { readonly inputId: string; readonly message: string } | null;
  /** True while Save or Cancel is in flight. */
  readonly busy: boolean;
  /** Pauses `input` on the controller and opens it in the composer. */
  readonly start: (input: Input) => void;
  /** Updates the draft text. */
  readonly writeText: (text: string) => void;
  /** Saves the edited text and attachments and releases the delivery hold. */
  readonly save: () => void;
  /** Discards edits and releases the delivery hold. */
  readonly cancel: () => void;
  /** Attachment shelf and upload handlers for the active edit. */
  readonly attachments: ComposerAttachments;
  /** Notice line for attachment refusals or send blockers while editing. */
  readonly notice: string | null;
  /** Cancel and Save step controls for `ComposerFrame`. */
  readonly step: ComposerStep;
}

/**
 * Drives queued-input editing for `sessionId`: pausing before opening,
 * managing the edit's text and image shelf, saving or cancelling with hold
 * release, and recovering gracefully if the edited input leaves the queue
 * externally.
 */
export function useQueuedEdit({
  sessionId,
  session,
  waiting,
  model,
  readOnly,
  onStarted,
}: {
  readonly sessionId: string;
  readonly session: Session;
  readonly waiting: readonly Input[];
  readonly model: ShelfModel;
  readonly readOnly: boolean;
  readonly onStarted: () => void;
}): QueuedEditControl {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client, pendingSubmissions, uploads } = controller;
  const queryClient = useQueryClient();
  const active = useSyncExternalStore(subscribe, () => readEditDraft(sessionId));
  const [startingId, setStartingId] = useState<string | null>(null);
  const [startFailure, setStartFailure] = useState<{
    readonly inputId: string;
    readonly message: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  // If the edited input leaves the waiting queue externally (for example
  // cancelled from another client or because the session exited), exit edit
  // mode cleanly and preserve modified unsaved text in the composer draft.
  const activeInputId = active?.inputId ?? null;
  const stillWaiting =
    activeInputId !== null && waiting.some((input) => input.id === activeInputId);
  useEffect(() => {
    if (activeInputId === null || stillWaiting || saving || cancelling) return;
    const current = readEditDraft(sessionId);
    if (current === null || current.inputId !== activeInputId) return;
    for (const item of current.attachments) uploads.discard(item);
    writeEditDraft(sessionId, null);
    if (current.text !== current.originalText && current.text.trim() !== "") {
      const existing = pendingSubmissions.read(sessionId).message.text;
      const merged = existing.trim() === "" ? current.text : `${current.text}\n\n${existing}`;
      pendingSubmissions.writeText(sessionId, merged);
      pendingSubmissions.recordFailure(
        sessionId,
        "That queued message left the queue; your unsaved edits were kept here.",
      );
    }
  }, [activeInputId, stillWaiting, saving, cancelling, sessionId, uploads, pendingSubmissions]);

  const invalidateQueue = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });

  const start = (input: Input): void => {
    if (readOnly || !canEditQueuedInputs(session) || startingId !== null || saving || cancelling) {
      return;
    }
    if (active !== null) {
      if (active.inputId === input.id) onStarted();
      return;
    }
    setStartFailure(null);
    setRefusal(null);
    setStartingId(input.id);

    void client.input
      .update({
        params: { id: sessionId, inputId: input.id },
        payload: { paused: true },
      })
      .then(
        async (paused) => {
          writeEditDraft(sessionId, {
            inputId: paused.id,
            originalText: paused.text,
            originalAttachmentIds: paused.attachments.map((attachment) => attachment.id),
            text: paused.text,
            attachments: createCarriedShelfItems(paused.attachments),
            carriedCommentIds: listCarriedCommentIds(paused),
            hasContext: (paused.context?.length ?? 0) > 0,
            failure: null,
          });
          await invalidateQueue();
          onStarted();
        },
        (error: unknown) => {
          setStartFailure({ inputId: input.id, message: readErrorMessage(error) });
          void invalidateQueue();
        },
      )
      .finally(() => {
        setStartingId(null);
      });
  };

  const startUpload = (item: ShelfItem): void => {
    if (item.file === null) return;
    const { file } = item;
    void uploads.add(item.key, file).then((outcome) => {
      if (outcome.status === "cancelled") return;
      if (outcome.status === "uploaded") {
        queryClient.setQueryData(
          attachmentContentQuery(client, outcome.attachment.id).queryKey,
          file,
        );
      }
      updateEditDraft(sessionId, (current) => ({
        ...current,
        attachments: applyUploadOutcome(current.attachments, item.key, outcome),
      }));
    });
  };

  const addFiles = (files: readonly File[]): void => {
    const current = readEditDraft(sessionId);
    if (current === null) return;
    const added = addFilesToShelf(current.attachments, files, model);
    setRefusal(added.refusals.length === 0 ? null : added.refusals.join(" "));
    if (added.shelf === current.attachments) return;
    updateEditDraft(sessionId, (draft) => ({ ...draft, attachments: added.shelf, failure: null }));
    for (const item of added.shelf.slice(current.attachments.length)) startUpload(item);
  };

  const removeAttachment = (key: string): void => {
    const current = readEditDraft(sessionId);
    if (current === null) return;
    const item = current.attachments.find((each) => each.key === key);
    if (item === undefined) return;
    uploads.discard(item);
    updateEditDraft(sessionId, (draft) => ({
      ...draft,
      attachments: removeShelfItem(draft.attachments, key),
      failure: null,
    }));
  };

  const retryAttachment = (key: string): void => {
    const current = readEditDraft(sessionId);
    if (current === null) return;
    const item = current.attachments.find((each) => each.key === key);
    if (item === undefined || item.file === null) return;
    updateEditDraft(sessionId, (draft) => ({
      ...draft,
      attachments: markShelfItemUploading(draft.attachments, key),
      failure: null,
    }));
    startUpload(item);
  };

  const shelf = active?.attachments ?? [];
  const sendBlock = describeSendBlock(shelf, model);
  const busy = saving || cancelling;
  const ready =
    active !== null &&
    canSaveQueuedEdit({
      text: active.text,
      uploadedAttachmentCount: listUploadedAttachmentIds(shelf).length,
      hasContext: active.hasContext,
      imageSendBlocked: sendBlock !== null,
      saving: busy,
    });

  const save = (): void => {
    const current = readEditDraft(sessionId);
    if (current === null || !ready || busy) return;
    setSaving(true);
    setRefusal(null);
    updateEditDraft(sessionId, (draft) => ({ ...draft, failure: null }));
    const payload = buildQueuedEditSavePayload({
      text: current.text,
      originalText: current.originalText,
      attachmentIds: listUploadedAttachmentIds(current.attachments),
      originalAttachmentIds: current.originalAttachmentIds,
    });
    void client.input
      .update({
        params: { id: sessionId, inputId: current.inputId },
        payload,
      })
      .then(
        async () => {
          writeEditDraft(sessionId, null);
          await Promise.all([
            invalidateQueue(),
            queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
          ]);
        },
        (error: unknown) => {
          const expired = findExpiredShelfKeys(error, current.attachments);
          updateEditDraft(sessionId, (draft) => ({
            ...draft,
            attachments:
              expired.length > 0
                ? markShelfItemsExpired(draft.attachments, expired)
                : draft.attachments,
            failure: readErrorMessage(error),
          }));
          void invalidateQueue();
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  const cancel = (): void => {
    const current = readEditDraft(sessionId);
    if (current === null || busy) return;
    setCancelling(true);
    setRefusal(null);
    updateEditDraft(sessionId, (draft) => ({ ...draft, failure: null }));
    void client.input
      .update({
        params: { id: sessionId, inputId: current.inputId },
        payload: { paused: false },
      })
      .then(
        async () => {
          for (const item of current.attachments) uploads.discard(item);
          writeEditDraft(sessionId, null);
          await Promise.all([
            invalidateQueue(),
            queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
          ]);
        },
        async (error: unknown) => {
          if (isQueuedInputGoneError(error)) {
            for (const item of current.attachments) uploads.discard(item);
            writeEditDraft(sessionId, null);
            await invalidateQueue();
            return;
          }
          // Transient failure: the input may still be paused, so keep the edit
          // open with its error visible for retry.
          updateEditDraft(sessionId, (draft) => ({
            ...draft,
            failure: readErrorMessage(error),
          }));
        },
      )
      .finally(() => {
        setCancelling(false);
      });
  };

  return {
    active,
    startingId,
    startFailure,
    busy,
    start,
    writeText: (text) => {
      updateEditDraft(sessionId, (draft) => ({ ...draft, text, failure: null }));
    },
    save,
    cancel,
    attachments: {
      shelf,
      model,
      onRemove: removeAttachment,
      onRetry: retryAttachment,
      attachBlockedReason:
        readOnly || model.imageInput !== null ? null : `${model.modelName} does not accept images`,
      onFiles: addFiles,
    },
    notice: refusal ?? sendBlock,
    step: {
      label: session.status === "idle" ? "Save & send" : "Save",
      previousLabel: "Cancel",
      showsPrevious: true,
      canGoBack: !busy,
      ready,
      onPrevious: cancel,
      onStep: save,
    },
  };
}
