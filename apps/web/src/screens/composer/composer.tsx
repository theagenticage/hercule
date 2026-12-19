import { useCallback, useRef, useState, type DragEvent, type JSX } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  buildBranchField,
  findArrowUpEditTarget,
  findDraftSubject,
  buildModelMenu,
  buildOptionsLabel,
  buildPendingModelNote,
  listProjectRepos,
  queryKeys,
  resolveDisplayTimezone,
  setWorkspaceStartingRevision,
  buildWorkspaceMenu,
  findProviderPluginId,
  type Thread,
  isMutationRunning,
  readErrorMessage,
  resolveWorkKey,
  splitQueuedInputs,
} from "@hercule/client-core";
import { buildReviewContext, countCommentsOverLimit } from "@hercule/client-core/changes";
import { resolveDraftMcpServerIds } from "@hercule/client-core/mcp-servers";
import { Button, cn, ImageLightbox } from "@hercule/ui";
import { settingsQuery } from "../../app/queries";
import {
  harnessesQuery,
  inputsQuery,
  localRunnerQuery,
  modelProfilesQuery,
  pluginsQuery,
  projectsQuery,
  providerAccountsQuery,
  providersQuery,
  resourcesQuery,
  runnersQuery,
  sessionsQuery,
  workspacesQuery,
} from "../../app/screen-queries";
import { AccessModeSelector } from "./access-mode-selector";
import { AttachmentShelf, DropOverlay } from "./attachment-shelf";
import { ComposerCard } from "./composer-card";
import { ProviderMark } from "../provider-mark";
import { SESSION_STOP_TITLE, StopButton } from "../stop-button";
import { ThreadServersProvider } from "../thread-servers";
import { QueuedReviewChips, ReviewChips } from "../review/review-chips";
import { reviewCommentMutationKey, useNextMessageComments } from "../review/use-review-comments";
import { useWebQueuedEdit } from "../thread/use-queued-edit";
import { PreviousButton, SendButton, StepButton, VoiceButton } from "./controls";
import { DraftHero } from "./draft-hero";
import { Lip } from "./lip";
import { ThreadPlusMenu } from "./thread-plus-menu";
import { buildSignInSlot } from "./sign-in-slot";
import { ModelOptionsSelector } from "./model-options-selector";
import { ModelSelector } from "./model-selector";
import { MessageBox } from "./message-box";
import { useComposerAnswer } from "./use-composer-answer";
import { useComposerModel } from "./use-composer-model";
import { useNewModelSave } from "./use-new-model-save";
import { useTypingGuard } from "./use-typing-guard";

type SelectorKey = "plus" | "accessMode" | "options" | "model" | "workspace" | "branch" | "machine";

/** Checks whether a drag carries files, rather than text or a link. */
const isFileDrag = (event: DragEvent): boolean => event.dataTransfer.types.includes("Files");

/**
 * Whether the `+` menu's MCP servers row works while the composer answers an
 * agent's question. It edits the thread's list, not the answer, so it does.
 * Set it to `false` to draw the row off, as the attach row is while
 * answering, with `SERVERS_OFF_WHILE_ANSWERING` as the reason. This is the
 * one place that decides it. Decided by Rogier, 2026-11-22.
 */
const SERVERS_WORK_WHILE_ANSWERING = true;
const SERVERS_OFF_WHILE_ANSWERING = "Not while answering a question";

/**
 * The composer: the thread's settings, and the message about to be sent to it.
 * The same component serves a draft and an active thread. `useComposerModel`
 * handles the difference, and every lock, dimmed row and blocker comes from
 * `buildComposerFields`.
 *
 * While the Request dock shows a question the composer answers, the composer
 * is in answer mode (`useComposerAnswer`): the text field shows and edits the
 * shown question's own answer, and the step button takes the place of Send.
 * Answers are plain text, so Attach is off, the shelf is hidden and a pasted
 * or dropped file is refused. The message, its images and the model and
 * option picks are not touched, and the message comes back when answer mode
 * ends. A question that arrives while the user is typing a message waits for
 * the user to pause (`useTypingGuard`).
 *
 * An active thread's Review Comments included in the next message show as
 * chips above the field (`ReviewChips`) and go with the message, which may
 * then have no words; Send waits until they are read, while a write to them
 * runs, and while there are more than one message carries. A read that
 * failed says so, with Retry.
 *
 * The `+` opens a menu: Attach, and the thread's MCP servers (`ThreadPlusMenu`).
 * Answer mode turns Attach off but leaves the MCP servers row working,
 * because that row edits the thread's list and not the answer being written
 * (`SERVERS_WORK_WHILE_ANSWERING`; decided by Rogier, 2026-11-22). The servers are read only when the thread has
 * some, or when the MCP row or the picker opens.
 */
export function Composer({
  thread,
  onSend,
}: {
  readonly thread: Thread;
  /** Called after a message is sent; an active thread uses it to scroll back to the bottom. */
  readonly onSend?: () => void;
}): JSX.Element {
  const { client, uploads, detectLocalRunner } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const providers = useSuspenseQuery(providersQuery(client)).data;
  const plugins = useSuspenseQuery(pluginsQuery(client)).data;
  const harnesses = useSuspenseQuery(harnessesQuery(client)).data;
  const modelProfiles = useSuspenseQuery(modelProfilesQuery(client)).data;
  // The zone in which a New row says when its model arrived.
  const settings = useSuspenseQuery(settingsQuery(client)).data.user;
  const timezone = resolveDisplayTimezone(settings.timezone);
  const runners = useSuspenseQuery(runnersQuery(client)).data.items;
  const thisMacRunnerId = useQuery(localRunnerQuery(detectLocalRunner, runners)).data ?? null;
  // The catalogs the workspace menu reads. If the controller cannot return
  // them, the composer simply offers no project and no workspace.
  const projects = useQuery(projectsQuery(client)).data?.items ?? [];
  const resources = useQuery(resourcesQuery(client)).data?.items ?? [];
  const workspaces = useQuery(workspacesQuery(client)).data?.items ?? [];
  const sessions = useQuery(sessionsQuery(client)).data?.items ?? [];
  const catalogs = {
    accounts,
    providers,
    harnesses,
    modelProfiles,
    runners,
    thisMacRunnerId,
    projects,
    resources,
    workspaces,
    sessions,
  };
  const [open, setOpen] = useState<SelectorKey | null>(null);
  // The model pill's element. The lip's branch menu measures it to stay clear of the pill.
  const pill = useRef<HTMLSpanElement>(null);
  const messageBoxRef = useRef<HTMLTextAreaElement>(null);
  const [filter, setFilter] = useState("");
  // The profile the user opened in the model menu by clicking its head. It
  // lasts as long as the menu is open, like the filter.
  const [openedProfileId, setOpenedProfileId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // The position of the shelf image shown large, or null when none is.
  const [preview, setPreview] = useState<number | null>(null);
  const newModelSave = useNewModelSave(client);
  const model = useComposerModel(thread, catalogs, client, uploads, onSend);
  const guard = useTypingGuard();
  const session = thread.kind === "active" ? thread.session : null;
  const queuedRows = useQuery({
    ...inputsQuery(client, session?.id ?? ""),
    enabled: session !== null,
  }).data;
  const waitingInputs =
    session === null || queuedRows === undefined
      ? undefined
      : splitQueuedInputs(session, queuedRows).waiting;
  const focusMessageBox = useCallback(() => {
    messageBoxRef.current?.focus();
  }, []);
  const recoverUnsavedEdit = useCallback(
    (unsaved: string) => {
      const existing = model.message.text;
      model.setMessage(existing.trim() === "" ? unsaved : `${unsaved}\n\n${existing}`);
    },
    [model],
  );
  const queuedEdit = useWebQueuedEdit({
    session,
    waiting: waitingInputs,
    model: model.fields.model,
    readOnly: model.readOnly !== null,
    onRecoverUnsaved: recoverUnsavedEdit,
    onFocusField: focusMessageBox,
  });
  const editing = queuedEdit.active;
  const answer = useComposerAnswer(client, session, guard.holding || editing !== null);
  const fields = model.fields;
  const { config } = model.resolved;
  const pending = buildPendingModelNote(model.resolved);
  const signIn = buildSignInSlot(client, () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.providerAccounts() });
  });
  // A click that opens selector B is also a click outside selector A. So a
  // close request clears the open selector only if that selector asked to close.
  const handleOpenChange = (key: SelectorKey, next: boolean): void => {
    setOpen((current) => (next ? key : current === key ? null : current));
    if (key === "model" && !next) {
      setFilter("");
      setOpenedProfileId(null);
      newModelSave.clearRefusal();
    }
  };
  // The model menu is built only while it is open.
  const models =
    open === "model"
      ? buildModelMenu(catalogs, config, {
          kind: model.kind,
          filter,
          recent: model.recent,
          runnerId: model.menuRunnerId,
          openedProfileId,
          lastOpenProfileId: model.lastOpenProfileId,
          now: new Date(),
          timezone,
        })
      : null;
  const projectId = config.projectId ?? null;
  const pick = fields.workspace.value;
  const menu = buildWorkspaceMenu({
    repos: listProjectRepos(resources, projectId),
    workspaces,
    sessions,
    runners,
    // Use the machine the fields resolved, not the draft's raw pick. The two
    // differ before anything is picked, and the raw pick would make the menu
    // say the repo is not cloned on a machine the draft's sentence never named.
    runnerId: fields.machine.runnerId,
    pick,
  });
  const branch = buildBranchField(pick, { workspaces, runnerId: fields.machine.runnerId });
  const cannotSend = fields.blocked !== null || model.readOnly !== null || model.sending;
  const shelf = editing !== null ? editing.attachments : model.message.attachments;
  // The comments included in the next message go with it, so a message of comments alone
  // sends. Send waits until the thread's comments are read, so a message never leaves without
  // a chip it should carry; a read that failed says so, with a retry. While a
  // chip's or a card's write is on its way, Send waits, so the message never carries the
  // comments as they were before it; past the most one message carries, it waits too, as the
  // chips' row says. A draft has no comments.
  const review = useNextMessageComments(session?.id ?? null);
  const canSend =
    !cannotSend &&
    model.attachmentBlock === null &&
    review.read &&
    !review.writing &&
    countCommentsOverLimit(review.included) === 0 &&
    (model.message.text.trim() !== "" || shelf.length > 0 || review.included.length > 0);
  const attachDisabledReason =
    model.readOnly ??
    (fields.model.imageInput !== null ? null : `${fields.model.modelName} does not accept images`);
  const submitMessage = (): void => {
    // Even a send that fails ends the typing guard: the user has finished the message.
    guard.release();
    // `canSend` is as of the last render: a chip's write pressed since is read here.
    if (session !== null && isMutationRunning(queryClient, reviewCommentMutationKey(session.id))) {
      return;
    }
    model.submit(buildReviewContext(review.included).context);
  };
  const notice =
    editing !== null
      ? queuedEdit.notice
      : answer === null
        ? (model.refusal ?? model.attachmentBlock)
        : answer.notice;
  const noticeFailed =
    editing !== null
      ? queuedEdit.noticeFailed
      : answer === null
        ? model.refusal !== null
        : answer.refusedFile;
  // Each mode shows its own failure. A message that failed to send is shown
  // when the message comes back, and a failed answer is not shown beside the
  // message. A failure to stop the agent belongs to both.
  const stopFailure = model.stopError === null ? null : readErrorMessage(model.stopError);
  const sendFailure = model.sendError === null ? null : readErrorMessage(model.sendError);
  const errorText =
    editing !== null
      ? (queuedEdit.failure ?? stopFailure)
      : answer === null
        ? (sendFailure ?? stopFailure)
        : (answer.failure ?? stopFailure);
  const hasStashedDraft = model.message.text.trim() !== "" || model.message.attachments.length > 0;
  const openArrowUpEdit = (): void => {
    if (waitingInputs === undefined) return;
    const target = findArrowUpEditTarget(waitingInputs);
    if (target !== undefined) queuedEdit.start(target);
  };
  const card = (
    // A draft shows its sentence above the card, and the sentence takes the free space.
    <div className={fields.lead === null ? "flex w-full flex-col" : "flex w-full flex-1 flex-col"}>
      {fields.lead === null ? null : (
        <DraftHero
          subject={findDraftSubject(pick, workspaces, projectId, projects)}
          lead={fields.lead}
          blocked={fields.blocked}
          signInSlot={signIn}
        />
      )}
      <div
        onPaste={(event) => {
          const files = [...event.clipboardData.files];
          if (files.length === 0 || model.readOnly !== null) return;
          event.preventDefault();
          if (editing !== null) queuedEdit.attachFiles(files);
          else if (answer === null) model.attachFiles(files);
          else answer.attachments.onFiles();
        }}
        onDragEnter={(event) => {
          // An answer takes no files, so it offers no place to drop them.
          if (isFileDrag(event) && model.readOnly === null && (editing !== null || answer === null))
            setDragging(true);
        }}
        onDragOver={(event) => {
          // Without this the browser refuses the drop and opens the file instead.
          if (isFileDrag(event) && model.readOnly === null) event.preventDefault();
        }}
        onDragLeave={(event) => {
          // A drag moving between the card's own children leaves one of them,
          // not the card.
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          setDragging(false);
          if (!isFileDrag(event) || model.readOnly !== null) return;
          event.preventDefault();
          if (editing !== null) queuedEdit.attachFiles([...event.dataTransfer.files]);
          else if (answer === null) model.attachFiles([...event.dataTransfer.files]);
          else answer.attachments.onFiles();
        }}
      >
        <ComposerCard editing={editing !== null}>
          {dragging ? <DropOverlay /> : null}
          {editing !== null ? (
            <>
              <div
                role="status"
                className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1 text-fine text-live"
              >
                <span className="font-emph">Editing queued message</span>
                <span className="text-muted">
                  {hasStashedDraft ? "Draft kept · Esc to cancel" : "Esc to cancel"}
                </span>
              </div>
              {session !== null && editing.carriedCommentIds.length > 0 ? (
                <QueuedReviewChips sessionId={session.id} ids={editing.carriedCommentIds} />
              ) : null}
            </>
          ) : null}
          {/* While the composer answers a question or edits a queued message, new review comments are hidden. */}
          {editing === null && answer === null && session !== null ? (
            <ReviewChips
              sessionId={session.id}
              workKey={resolveWorkKey(session)}
              workspaceId={session.workspaceId ?? undefined}
            />
          ) : null}
          {editing !== null || answer === null ? (
            <AttachmentShelf
              shelf={shelf}
              model={fields.model}
              onPreview={setPreview}
              onRemove={editing !== null ? queuedEdit.removeAttachment : model.removeAttachment}
              onRetry={editing !== null ? queuedEdit.retryAttachment : model.retryAttachment}
            />
          ) : null}
          <MessageBox
            onInputNode={(node) => {
              messageBoxRef.current = node;
            }}
            value={
              editing !== null ? editing.text : answer === null ? model.message.text : answer.text
            }
            placeholder={
              editing !== null
                ? "Edit queued message..."
                : answer === null
                  ? model.placeholder
                  : answer.placeholder
            }
            readOnly={
              model.readOnly !== null ||
              (editing !== null ? queuedEdit.busy : (answer?.locked ?? false))
            }
            onChange={(text) => {
              if (editing !== null) {
                queuedEdit.writeText(text);
                return;
              }
              if (answer !== null) {
                answer.onTextChange(text);
                return;
              }
              guard.holdAfterEdit();
              model.setMessage(text);
            }}
            onSubmit={() => {
              if (editing !== null) queuedEdit.save();
              else if (answer !== null) answer.step.onStep();
              else if (canSend) submitMessage();
              else guard.release();
            }}
            onEscape={editing !== null ? queuedEdit.cancel : undefined}
            onArrowUpWhenEmpty={
              editing === null && answer === null && model.readOnly === null && session !== null
                ? openArrowUpEdit
                : undefined
            }
            onBlur={guard.release}
            // Only a composition in the Message Draft holds off a question.
            // While answering or editing, the hold is not needed.
            onCompositionStart={
              editing === null && answer === null
                ? () => {
                    guard.reportComposing(true);
                  }
                : undefined
            }
            onCompositionEnd={
              editing === null && answer === null
                ? () => {
                    guard.reportComposing(false);
                  }
                : undefined
            }
          />
          {/* Two clusters in a wrapping row. The pickers (Attach, access mode,
              options, model) are one cluster and the actions (dictation,
              Stop, Previous, the step or send button) are another, which never
              shrinks or splits. The pickers' flex basis is the least they need:
              Attach, a few characters of the access mode, the options trigger
              and a model pill with its logo and a few characters. While that
              and the actions fit on one line, the pickers grow into the free
              space and the model controls sit next to the actions. Otherwise
              the actions wrap to their own line, right-aligned, and the
              pickers keep the whole line above them to shrink into. Nothing
              is measured in JavaScript. */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
            <div className="flex min-w-0 flex-[1_1_304px] items-center gap-1.5">
              <ThreadPlusMenu
                client={client}
                thread={thread}
                projectId={projectId}
                recordThreadChoice={model.recordThreadChoice}
                open={open === "plus"}
                onOpenChange={(next) => {
                  handleOpenChange("plus", next);
                }}
                attachDisabledReason={
                  editing !== null || answer === null
                    ? attachDisabledReason
                    : answer.attachments.attachBlockedReason
                }
                serversOffReason={
                  editing === null && answer !== null && !SERVERS_WORK_WHILE_ANSWERING
                    ? SERVERS_OFF_WHILE_ANSWERING
                    : null
                }
                // The picker can come back after a question took the composer
                // over, so the mode is read when the files arrive, as for paste.
                onFiles={(files) => {
                  if (editing !== null) queuedEdit.attachFiles(files);
                  else if (answer === null) model.attachFiles(files);
                  else answer.attachments.onFiles();
                }}
              />
              {/* The access mode is cut with an ellipsis, but not below about five characters. */}
              <span className="flex min-w-[80px] shrink">
                <AccessModeSelector
                  mode={fields.accessMode.value}
                  items={fields.accessMode.rows}
                  locked={fields.accessMode.locked}
                  open={open === "accessMode"}
                  onOpenChange={(next) => {
                    handleOpenChange("accessMode", next);
                  }}
                  onPick={(mode) => {
                    model.recordThreadChoice({ kind: "accessMode", value: mode });
                  }}
                />
              </span>
              {pending === null ? null : (
                <span className="ml-1 min-w-0 truncate font-mono text-[11px] text-attn">
                  {pending}
                </span>
              )}
              {/* The group's minimum is the sum of its children's: the options
                  trigger's 84px, the gap, and the pill's 96px. */}
              <div
                className={cn(
                  "ml-auto flex shrink items-center gap-1.5",
                  fields.options === null ? "min-w-24" : "min-w-[186px]",
                )}
              >
                {fields.options === null ? null : (
                  <ModelOptionsSelector
                    descriptors={fields.options}
                    selected={config.options}
                    label={buildOptionsLabel(fields.options, config.options)}
                    modelName={fields.model.pill.name}
                    disabled={model.readOnly !== null || editing !== null}
                    open={open === "options"}
                    onOpenChange={(next) => {
                      handleOpenChange("options", next);
                    }}
                    onPick={(id, value) => {
                      model.recordThreadChoice({ kind: "option", id, value });
                    }}
                  />
                )}
                {/* The pill is cut with an ellipsis, but never below its logo and a few characters. */}
                <span ref={pill} className="inline-flex min-w-24 shrink">
                  <ModelSelector
                    menu={models}
                    filter={filter}
                    onFilter={setFilter}
                    onOpenProfile={(profileId) => {
                      setOpenedProfileId(profileId);
                      model.rememberOpenProfile(profileId);
                    }}
                    onAddNewModel={newModelSave.add}
                    onDismissNewModel={newModelSave.dismiss}
                    savingNewModels={newModelSave.saving}
                    newModelRefusal={newModelSave.refusal}
                    pill={fields.model.pill}
                    disabled={model.readOnly !== null || editing !== null}
                    open={open === "model"}
                    onOpenChange={(next) => {
                      handleOpenChange("model", next);
                    }}
                    onChoose={model.recordThreadChoice}
                    renderProviderMark={(providerId) => (
                      <ProviderMark
                        pluginId={findProviderPluginId(providers, { providerId })}
                        plugins={plugins}
                        className="size-[11px]"
                      />
                    )}
                    signInSlot={signIn}
                  />
                </span>
              </div>
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <VoiceButton />
              {model.busy ? <StopButton title={SESSION_STOP_TITLE} onStop={model.stop} /> : null}
              {editing !== null ? (
                <>
                  <PreviousButton
                    label="Cancel"
                    disabled={queuedEdit.busy}
                    onPrevious={queuedEdit.cancel}
                  />
                  <StepButton
                    label={queuedEdit.saveLabel}
                    disabled={!queuedEdit.ready}
                    onStep={queuedEdit.save}
                  />
                </>
              ) : answer === null ? (
                <SendButton tip={model.sendTip} disabled={!canSend} onSend={submitMessage} />
              ) : (
                <>
                  {answer.step.showsPrevious ? (
                    <PreviousButton
                      disabled={!answer.step.canGoBack}
                      onPrevious={answer.step.onPrevious}
                    />
                  ) : null}
                  <StepButton
                    label={answer.step.label}
                    disabled={!answer.step.ready || model.readOnly !== null}
                    onStep={answer.step.onStep}
                  />
                </>
              )}
            </div>
          </div>
          {editing !== null || answer !== null || review.read || review.failure === null ? null : (
            <p className="flex items-center gap-2 text-fine text-fail" role="alert">
              <span className="min-w-0">
                Could not read this thread's review comments, so the message waits:{" "}
                {readErrorMessage(review.failure)}
              </span>
              <Button variant="quiet" onClick={review.retry} className="shrink-0 text-fine">
                Retry
              </Button>
            </p>
          )}
          {errorText === null ? null : (
            <p className="text-fine text-fail" role="alert">
              {errorText}
            </p>
          )}
          {notice === null ? null : (
            <p
              className={noticeFailed ? "text-fine text-fail" : "text-fine text-muted"}
              role="status"
            >
              {notice}
            </p>
          )}
        </ComposerCard>
      </div>
      {preview === null ? null : (
        <ImageLightbox
          images={shelf.map((item) => ({
            key: item.key,
            name: item.name,
            blob:
              item.file ??
              (item.status === "uploaded"
                ? queryClient.getQueryData<Blob>(queryKeys.attachmentContent(item.attachment.id))
                : undefined),
          }))}
          index={Math.min(preview, shelf.length - 1)}
          onIndexChange={setPreview}
          onClose={() => {
            setPreview(null);
          }}
        />
      )}
      <Lip
        workspace={fields.workspace}
        menu={menu}
        branch={branch}
        machine={fields.machine}
        pill={pill}
        open={open === "workspace" || open === "branch" || open === "machine" ? open : null}
        onOpenChange={handleOpenChange}
        onPickWorkspace={(picked) => {
          model.recordThreadChoice({ kind: "workspace", workspace: picked });
        }}
        onPickBranch={(picked) => {
          model.recordThreadChoice({
            kind: "workspace",
            workspace: setWorkspaceStartingRevision(pick, picked),
          });
        }}
        onPickRunner={(runnerId) => {
          model.recordThreadChoice({ kind: "runner", runnerId });
        }}
      />
    </div>
  );
  // A started thread's servers are shared by its page, which also draws the lines about them.
  return thread.kind === "draft" ? (
    <ThreadServersProvider
      thread={{
        kind: "draft",
        projectId,
        pickedIds: resolveDraftMcpServerIds(model.picks, projectId),
      }}
    >
      {card}
    </ThreadServersProvider>
  ) : (
    card
  );
}
