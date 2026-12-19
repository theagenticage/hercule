/**
 * Holds and drives the active queued-input edit for a thread's composer in the
 * web app, matching Desktop's durable hold flow:
 *
 * - starting an edit pauses the input on the controller (`paused: true`) before
 *   loading its text and carried images into the composer;
 * - saving writes the updated text and attachments and releases the hold
 *   (`paused: false`) in one `input.update` call;
 * - cancelling discards only newly uploaded images and releases the hold
 *   (`paused: false`).
 *
 * Kept in a small per-session store so `QueuedInputs` and `Composer` stay in
 * sync without threading props through `AgentPage`, and so switching threads
 * and coming back keeps the active edit intact.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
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
  type HerculeClient,
  type ShelfItem,
  type ShelfModel,
} from "@hercule/client-core";
import { listCarriedCommentIds } from "@hercule/client-core/changes";
import type { Input, Session } from "@hercule/contract";

/** One queued input currently open in the web composer for editing. */
export interface WebQueuedEditDraft {
  readonly inputId: string;
  readonly originalText: string;
  readonly originalAttachmentIds: readonly string[];
  readonly text: string;
  readonly attachments: readonly ShelfItem[];
  readonly carriedCommentIds: readonly string[];
  readonly hasContext: boolean;
  readonly failure: string | null;
}

interface SessionEditSlot {
  readonly draft: WebQueuedEditDraft | null;
  readonly startingId: string | null;
  readonly startFailure: { readonly inputId: string; readonly message: string } | null;
}

const EMPTY_SLOT: SessionEditSlot = {
  draft: null,
  startingId: null,
  startFailure: null,
};

const slots = new Map<string, SessionEditSlot>();
const focusHandlers = new Map<string, () => void>();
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

const readSlot = (sessionId: string): SessionEditSlot => slots.get(sessionId) ?? EMPTY_SLOT;

const writeSlot = (sessionId: string, next: SessionEditSlot): void => {
  if (next.draft === null && next.startingId === null && next.startFailure === null) {
    slots.delete(sessionId);
  } else {
    slots.set(sessionId, next);
  }
  notify();
};

const updateDraft = (
  sessionId: string,
  change: (draft: WebQueuedEditDraft) => WebQueuedEditDraft,
): void => {
  const slot = readSlot(sessionId);
  if (slot.draft === null) return;
  writeSlot(sessionId, { ...slot, draft: change(slot.draft) });
};

/** Clears every stored queued edit state. Used between tests. */
export const clearWebQueuedEdits = (): void => {
  if (slots.size === 0 && focusHandlers.size === 0) return;
  slots.clear();
  focusHandlers.clear();
  notify();
};

/** Reads the queued edit slot for `sessionId` (used by `QueuedInputs`). */
export function useQueuedEditSlot(sessionId: string): SessionEditSlot {
  return useSyncExternalStore(subscribe, () => readSlot(sessionId));
}

/**
 * Starts editing `input` on `sessionId`: releases any previously open edit on
 * the same session, pauses `input` on the controller, loads its latest words
 * and carried images into the composer, and focuses the composer field.
 */
export function startWebQueuedEdit({
  client,
  queryClient,
  session,
  input,
}: {
  readonly client: HerculeClient;
  readonly queryClient: QueryClient;
  readonly session: Session;
  readonly input: Input;
}): void {
  const sessionId = session.id;
  const current = readSlot(sessionId);
  if (!canEditQueuedInputs(session) || current.startingId !== null) return;
  if (current.draft !== null) {
    if (current.draft.inputId === input.id) focusHandlers.get(sessionId)?.();
    return;
  }
  writeSlot(sessionId, { ...current, startingId: input.id, startFailure: null });

  void client.input
    .update({
      params: { id: sessionId, inputId: input.id },
      payload: { paused: true },
    })
    .then(
      async (paused) => {
        writeSlot(sessionId, {
          draft: {
            inputId: paused.id,
            originalText: paused.text,
            originalAttachmentIds: paused.attachments.map((attachment) => attachment.id),
            text: paused.text,
            attachments: createCarriedShelfItems(paused.attachments),
            carriedCommentIds: listCarriedCommentIds(paused),
            hasContext: (paused.context?.length ?? 0) > 0,
            failure: null,
          },
          startingId: null,
          startFailure: null,
        });
        await queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });
        focusHandlers.get(sessionId)?.();
      },
      (error: unknown) => {
        writeSlot(sessionId, {
          ...readSlot(sessionId),
          startingId: null,
          startFailure: { inputId: input.id, message: readErrorMessage(error) },
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });
      },
    );
}

/** What `useWebQueuedEdit` hands to the web `Composer`. */
export interface WebQueuedEditControl {
  readonly active: WebQueuedEditDraft | null;
  readonly busy: boolean;
  readonly start: (input: Input) => void;
  readonly writeText: (text: string) => void;
  readonly attachFiles: (files: readonly File[]) => void;
  readonly removeAttachment: (key: string) => void;
  readonly retryAttachment: (key: string) => void;
  readonly save: () => void;
  readonly cancel: () => void;
  readonly ready: boolean;
  readonly saveLabel: string;
  readonly notice: string | null;
  readonly noticeFailed: boolean;
  readonly failure: string | null;
}

/**
 * Drives queued-input editing in the web `Composer` for `session` (or no-ops
 * when `session` is `null` on a draft thread).
 */
export function useWebQueuedEdit({
  session,
  waiting,
  model,
  readOnly,
  onRecoverUnsaved,
  onFocusField,
}: {
  readonly session: Session | null;
  /** The waiting queue, or `undefined` while the inputs query has not loaded yet. */
  readonly waiting: readonly Input[] | undefined;
  readonly model: ShelfModel;
  readonly readOnly: boolean;
  readonly onRecoverUnsaved: (text: string) => void;
  readonly onFocusField: () => void;
}): WebQueuedEditControl {
  const { client, uploads } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();
  const sessionId = session?.id ?? "";
  const slot = useSyncExternalStore(subscribe, () =>
    session === null ? EMPTY_SLOT : readSlot(session.id),
  );
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  useEffect(() => {
    if (sessionId === "") return undefined;
    focusHandlers.set(sessionId, onFocusField);
    return () => {
      if (focusHandlers.get(sessionId) === onFocusField) focusHandlers.delete(sessionId);
    };
  }, [sessionId, onFocusField]);

  const active = slot.draft;
  const activeInputId = active?.inputId ?? null;
  const waitingLoaded = waiting !== undefined;
  const stillWaiting =
    activeInputId !== null &&
    waiting !== undefined &&
    waiting.some((input) => input.id === activeInputId);

  useEffect(() => {
    if (
      sessionId === "" ||
      activeInputId === null ||
      !waitingLoaded ||
      stillWaiting ||
      saving ||
      cancelling
    ) {
      return;
    }
    const current = readSlot(sessionId).draft;
    if (current === null || current.inputId !== activeInputId) return;
    for (const item of current.attachments) uploads.discard(item);
    writeSlot(sessionId, { ...readSlot(sessionId), draft: null });
    if (current.text !== current.originalText && current.text.trim() !== "") {
      onRecoverUnsaved(current.text);
    }
  }, [
    sessionId,
    activeInputId,
    waitingLoaded,
    stillWaiting,
    saving,
    cancelling,
    uploads,
    onRecoverUnsaved,
  ]);

  const invalidateQueue = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });

  const startUpload = (item: ShelfItem): void => {
    if (item.file === null || sessionId === "") return;
    const { file } = item;
    void uploads.add(item.key, file).then((outcome) => {
      if (outcome.status === "cancelled") return;
      if (outcome.status === "uploaded") {
        queryClient.setQueryData(queryKeys.attachmentContent(outcome.attachment.id), file);
      }
      updateDraft(sessionId, (draft) => ({
        ...draft,
        attachments: applyUploadOutcome(draft.attachments, item.key, outcome),
      }));
    });
  };

  const attachFiles = (files: readonly File[]): void => {
    if (sessionId === "") return;
    const current = readSlot(sessionId).draft;
    if (current === null) return;
    const added = addFilesToShelf(current.attachments, files, model);
    setRefusal(added.refusals.length === 0 ? null : added.refusals.join(" "));
    if (added.shelf === current.attachments) return;
    updateDraft(sessionId, (draft) => ({ ...draft, attachments: added.shelf, failure: null }));
    for (const item of added.shelf.slice(current.attachments.length)) startUpload(item);
  };

  const removeAttachment = (key: string): void => {
    if (sessionId === "") return;
    const current = readSlot(sessionId).draft;
    if (current === null) return;
    const item = current.attachments.find((each) => each.key === key);
    if (item === undefined) return;
    uploads.discard(item);
    updateDraft(sessionId, (draft) => ({
      ...draft,
      attachments: removeShelfItem(draft.attachments, key),
      failure: null,
    }));
  };

  const retryAttachment = (key: string): void => {
    if (sessionId === "") return;
    const current = readSlot(sessionId).draft;
    if (current === null) return;
    const item = current.attachments.find((each) => each.key === key);
    if (item === undefined || item.file === null) return;
    updateDraft(sessionId, (draft) => ({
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
    !readOnly &&
    canSaveQueuedEdit({
      text: active.text,
      uploadedAttachmentCount: listUploadedAttachmentIds(shelf).length,
      hasContext: active.hasContext,
      imageSendBlocked: sendBlock !== null,
      saving: busy,
    });

  const save = (): void => {
    if (sessionId === "") return;
    const current = readSlot(sessionId).draft;
    if (current === null || !ready || busy) return;
    setSaving(true);
    setRefusal(null);
    updateDraft(sessionId, (draft) => ({ ...draft, failure: null }));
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
          writeSlot(sessionId, { ...readSlot(sessionId), draft: null });
          await Promise.all([
            invalidateQueue(),
            queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
          ]);
        },
        (error: unknown) => {
          const expired = findExpiredShelfKeys(error, current.attachments);
          updateDraft(sessionId, (draft) => ({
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
    if (sessionId === "") return;
    const current = readSlot(sessionId).draft;
    if (current === null || busy) return;
    setCancelling(true);
    setRefusal(null);
    updateDraft(sessionId, (draft) => ({ ...draft, failure: null }));
    void client.input
      .update({
        params: { id: sessionId, inputId: current.inputId },
        payload: { paused: false },
      })
      .then(
        async () => {
          for (const item of current.attachments) uploads.discard(item);
          writeSlot(sessionId, { ...readSlot(sessionId), draft: null });
          await Promise.all([
            invalidateQueue(),
            queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
          ]);
        },
        async (error: unknown) => {
          if (isQueuedInputGoneError(error)) {
            for (const item of current.attachments) uploads.discard(item);
            writeSlot(sessionId, { ...readSlot(sessionId), draft: null });
            await invalidateQueue();
            return;
          }
          updateDraft(sessionId, (draft) => ({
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
    busy,
    start: (input) => {
      if (session === null || readOnly) return;
      startWebQueuedEdit({ client, queryClient, session, input });
    },
    writeText: (text) => {
      if (sessionId === "") return;
      updateDraft(sessionId, (draft) => ({ ...draft, text, failure: null }));
    },
    attachFiles,
    removeAttachment,
    retryAttachment,
    save,
    cancel,
    ready,
    saveLabel: session?.status === "idle" ? "Save & send" : "Save",
    notice: refusal ?? sendBlock,
    noticeFailed: refusal !== null,
    failure: active?.failure ?? null,
  };
}
