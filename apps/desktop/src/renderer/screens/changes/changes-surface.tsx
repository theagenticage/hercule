/**
 * The Changes surface: one checkout's diff in the thread's side pane (spec
 * 17 §Change views). The side pane loads this module with `import()` the
 * first time a Changes tab opens, together with the diff's highlighter, so
 * none of it is in the first screen's chunk.
 */
import { useEffect, useEffectEvent, useRef, useState, type JSX, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  explainMissingBranch,
  explainUnreadableChanges,
  isChangesReadBehind,
  keyDiffScope,
  keyViewedFile,
  listDiffScopes,
  orderChangedFiles,
  startsFolded,
  type DiffScopeChoice,
} from "@hercule/client-core/changes";
import type { ChangedFile, DiffLayout, DiffScope } from "@hercule/contract";
import { runnersQuery, settingsQuery, workspacesQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { ChangesToolbar } from "./changes-toolbar";
import { keyQueryScope, workspaceChangesQuery } from "./changes-queries";
import { DiffFile, estimateDiffRows } from "./diff-file";
import { readDiffKey, type DiffKeyAction } from "./diff-keys";
import { FileRows } from "./file-rows";
import { CHANGES_SCROLLER_ATTRIBUTE } from "./use-file-diffs";
import { useVirtualLines } from "../use-virtual-lines";
import { useRefreshOnFileChange } from "./use-refresh-on-file-change";
import { markViewed, pruneViewed, useViewedFiles } from "./use-viewed-files";
import "./changes.css";

export { preloadDiffHighlighter } from "./diff-view";

/** The Viewed marks of files with no revision, which last only until the list is read again. */
interface UnkeptViewed {
  /** When the list they were marked in was read, as `dataUpdatedAt`. */
  readonly readAt: number;
  readonly paths: ReadonlySet<string>;
}

/** What the Refresh button started: which press, the scope it reads, whether it still runs, and why it failed. */
interface RefreshState {
  readonly id: number;
  readonly scopeKey: string;
  readonly running: boolean;
  readonly failure: string | undefined;
}

/** One file of the virtual list: its Changed File, and whether it is unfolded. */
interface FileLine {
  readonly key: string;
  readonly file: ChangedFile;
  readonly open: boolean;
}

/**
 * Returns about how tall a file of the list is before it is measured: its
 * 36px header and the 10px under it, and its diff's rows while unfolded.
 */
const estimateFileHeight = (line: FileLine): number =>
  46 + (line.open ? estimateDiffRows(line.file) * 20 + 4 : 0);

/** Returns the words the surface shows when a scope holds no change. */
const describeNoChanges = (scope: DiffScope): string =>
  scope.kind === "branch"
    ? "Nothing changed on this branch against its base."
    : scope.kind === "uncommitted"
      ? "Every change is in a commit."
      : "This commit changes no file.";

/**
 * Returns the file a key of the surface acts on, as an index into
 * `sections`, the files' elements in list order: the file holding the
 * focus, else the first file not yet scrolled past the top of `scroller`.
 * Returns -1 for an empty list.
 */
const findCurrentFile = (sections: readonly HTMLElement[], scroller: HTMLElement): number => {
  const focused = sections.findIndex((section) => section.contains(document.activeElement));
  if (focused !== -1) return focused;
  const top = scroller.getBoundingClientRect().top;
  const index = sections.findIndex((section) => section.getBoundingClientRect().bottom > top + 1);
  return index === -1 ? sections.length - 1 : index;
};

/**
 * Renders the Changes surface of the checkout `checkoutId` of the workspace
 * `workspaceId`, open beside the thread `sessionId`:
 *
 * - the toolbar (`ChangesToolbar`): the Diff Scope, "N files", the lines,
 *   the read's age when it may be behind, stacked or split (saved as
 *   `ui.diff.layout`), wrap, and Refresh;
 * - the compact file list, while "N files" shows it;
 * - each Changed File (`DiffFile`), in path order, in a virtual list: only
 *   the files in and near the view are drawn, so a list of 500 costs about
 *   what a list of 20 does. A file over 400 changed lines, a lockfile and a
 *   generated file start folded, and so does a file marked Viewed.
 *
 * It reads the file list when it opens and again 2 seconds after the thread
 * edits a file, and each file's diff as the file comes near the screen. A
 * read in the background that fails never replaces what is shown: the last
 * list and diffs stay, marked as not current, and the next edit tries again.
 * Only a Refresh the user pressed shows why it failed. A workspace that is
 * gone, not ready or on an offline runner says so instead of being read.
 *
 * The keys j and k (or ] and [) step to the next and the previous file, and
 * v marks the current file Viewed, while the focus is in the surface.
 */
export function ChangesSurface({
  workspaceId,
  checkoutId,
  sessionId,
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly sessionId: string;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const scrollerRef = useRef<HTMLDivElement>(null);

  const workspaces = useSuspenseQuery(workspacesQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  const workspace = workspaces.find((each) => each.id === workspaceId);
  const runner = runners.find((each) => each.id === workspace?.runnerId);
  const unreadable = explainUnreadableChanges(workspace, runner);
  const readable = unreadable === undefined;

  useEffect(() => {
    pruneViewed(new Set(workspaces.map((each) => each.id)));
  }, [workspaces]);

  const [scope, setScope] = useState<DiffScope | undefined>(undefined);
  const defaults = useQuery({
    ...workspaceChangesQuery(client, workspaceId, checkoutId, undefined),
    enabled: readable,
    subscribed: visible,
  });
  const changes = useQuery({
    ...workspaceChangesQuery(client, workspaceId, checkoutId, scope),
    enabled: readable,
    subscribed: visible,
  });
  // A read held from before the workspace became unreadable is not drawn: the surface says why instead.
  const read = readable ? changes.data : undefined;
  const files = read === undefined ? [] : orderChangedFiles(read.files);
  const scopeKey = read === undefined ? undefined : keyDiffScope(read.scope);

  const storedLayout = useQuery({
    ...settingsQuery(client),
    select: (settings): DiffLayout => settings.user["ui.diff.layout"] ?? "stacked",
  }).data;
  const saveLayout = useMutation({
    // One scope for every settings save, so they run in the order they were made.
    scope: { id: "settings" },
    mutationFn: (layout: DiffLayout) =>
      client.settings.update({ payload: { user: { "ui.diff.layout": layout } } }),
    onSuccess: (updated) => {
      queryClient.setQueryData(settingsQuery(client).queryKey, updated);
    },
  });
  const layout = saveLayout.isPending ? saveLayout.variables : (storedLayout ?? "stacked");
  const [wrap, setWrap] = useState(true);
  const look = { layout, wrap };

  const [fileListOpen, setFileListOpen] = useState(false);
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const viewedMarks = useViewedFiles();
  const [unkeptViewed, setUnkeptViewed] = useState<UnkeptViewed>({ readAt: 0, paths: new Set() });

  // What the Refresh button started, kept with the scope it read, so a scope picked
  // meanwhile never shows another scope's "Refreshing…" or failure.
  const [refreshState, setRefreshState] = useState<RefreshState | undefined>(undefined);
  const queryScopeKey = keyQueryScope(scope);
  const refreshing = refreshState?.scopeKey === queryScopeKey && refreshState.running;
  const refreshError = refreshState?.scopeKey === queryScopeKey ? refreshState.failure : undefined;

  // Counts the Refresh presses, so a press's answer writes its state only while it is the latest.
  const refreshCount = useRef(0);

  /**
   * Reads the list of the scope shown now again; each file then reads its
   * diff again if the list says it changed (`DiffFile`). The read is of that
   * scope's own query, so a scope picked meanwhile is neither read nor
   * reported on. `byUser` is true for the Refresh button: it alone shows why
   * a read failed, and it reads the default scope's commits again too. Its
   * state is written only while it is the latest press.
   */
  const refresh = async (byUser: boolean): Promise<void> => {
    if (!readable) return;
    const scopeKey = queryScopeKey;
    const id = byUser ? (refreshCount.current += 1) : undefined;
    if (id !== undefined) setRefreshState({ id, scopeKey, running: true, failure: undefined });
    const read = (options: ReturnType<typeof workspaceChangesQuery>) =>
      queryClient.fetchQuery({ ...options, staleTime: 0 });
    // The answer is the shown scope's failure, or undefined when its list was read.
    const failure = await Promise.all([
      read(workspaceChangesQuery(client, workspaceId, checkoutId, scope)),
      // The default scope's commits are read again too, which only the scope menu uses: a
      // failure keeps the menu's last commits and is not the shown scope's failure.
      byUser && scope !== undefined
        ? read(workspaceChangesQuery(client, workspaceId, checkoutId, undefined)).catch(
            () => undefined,
          )
        : undefined,
    ]).then(
      () => undefined,
      (error: unknown) => `Could not refresh: ${readErrorMessage(error)}`,
    );
    setRefreshState((current) => {
      if (id !== undefined) {
        return current?.id === id ? { id, scopeKey, running: false, failure } : current;
      }
      // A read in the background clears a failure of its own scope once it reads the list.
      return failure === undefined && current?.scopeKey === scopeKey && !current.running
        ? undefined
        : current;
    });
  };
  useRefreshOnFileChange(sessionId, () => {
    void refresh(false);
  });

  // The runner observed the workspace after the read and saw other changes, such as files a
  // formatter wrote at the turn's end: the list is read again, once per observation, so a
  // read that fails is not sent again until the next one.
  const observedBehind =
    read !== undefined &&
    workspace !== undefined &&
    isChangesReadBehind(read, changes.dataUpdatedAt, workspace, scope === undefined);
  const observedAt = workspace?.observedAt ?? null;
  const refreshedForObservation = useRef<string | null>(null);
  const refreshForObservation = useEffectEvent(() => {
    void refresh(false);
  });
  useEffect(() => {
    if (!observedBehind || observedAt === refreshedForObservation.current) return;
    refreshedForObservation.current = observedAt;
    refreshForObservation();
  }, [observedBehind, observedAt]);

  /**
   * Checks whether the file at `path` is marked Viewed at `revision`. A
   * file with no revision is viewed only until the list is read again.
   */
  const isViewedAt = (path: string, revision: ChangedFile["revision"]): boolean => {
    if (scopeKey === undefined) return false;
    const key = keyViewedFile({ workspaceId, checkoutId, scopeKey, path }, revision);
    return key === undefined
      ? unkeptViewed.readAt === changes.dataUpdatedAt && unkeptViewed.paths.has(path)
      : viewedMarks.has(key);
  };
  const isOpen = (file: ChangedFile): boolean =>
    folds.get(file.path) ?? !(isViewedAt(file.path, file.revision) || startsFolded(file));

  /**
   * Marks the file at `path` Viewed at `revision`, the revision of the diff
   * it shows, which folds it, or takes the mark off, which unfolds it.
   */
  const setViewed = (path: string, revision: ChangedFile["revision"], viewed: boolean): void => {
    if (scopeKey === undefined) return;
    const key = keyViewedFile({ workspaceId, checkoutId, scopeKey, path }, revision);
    if (key === undefined) {
      const paths = new Set(
        unkeptViewed.readAt === changes.dataUpdatedAt ? unkeptViewed.paths : [],
      );
      if (viewed) paths.add(path);
      else paths.delete(path);
      setUnkeptViewed({ readAt: changes.dataUpdatedAt, paths });
    } else {
      markViewed(key, viewed);
    }
    // The fold follows the mark again, whatever the user chose before.
    setFolds((current) => new Map([...current].filter(([each]) => each !== path)));
  };

  const setOpen = (path: string, open: boolean): void => {
    setFolds((current) => new Map(current).set(path, open));
  };

  // The file whose header holds the focus, which the virtual list keeps drawn however far
  // the list scrolls, and the file a jump moves the focus to once it is drawn.
  const [focusedPath, setFocusedPath] = useState<string | undefined>(undefined);
  const [focusTarget, setFocusTarget] = useState<string | undefined>(undefined);
  const clearFocusTarget = (): void => {
    setFocusTarget(undefined);
  };

  const lines = files.map((file) => ({ key: file.path, file, open: isOpen(file) }));
  const virtual = useVirtualLines({
    items: lines,
    scrollRef: scrollerRef,
    estimateSize: estimateFileHeight,
    focusedKey: focusTarget ?? focusedPath ?? null,
  });

  /** Scrolls the list so the file at `path` starts at its top, and moves the focus to its header once drawn. */
  const showFile = (path: string): void => {
    setFocusTarget(path);
    virtual.scrollToKey(path);
  };

  const actOnKey = (action: DiffKeyAction): void => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const sections = [...scroller.querySelectorAll<HTMLElement>("[data-file-path]")];
    const current = findCurrentFile(sections, scroller);
    if (current === -1) return;
    if (action === "toggleViewed") {
      // The checkbox knows the revision of the diff the file shows.
      sections[current]!.querySelector<HTMLInputElement>(".changes-viewed input")?.click();
      return;
    }
    const index = files.findIndex((file) => file.path === sections[current]!.dataset.filePath);
    const step = action === "nextFile" ? 1 : -1;
    showFile(files[Math.min(files.length - 1, Math.max(0, index + step))]!.path);
  };

  const pickScope = (choice: DiffScopeChoice): void => {
    const defaultKey = defaults.data === undefined ? undefined : keyDiffScope(defaults.data.scope);
    // The default scope is read under its own key, so picking it again reads nothing new.
    setScope(keyDiffScope(choice.scope) === defaultKey ? undefined : choice.scope);
  };

  const shownScopeKey =
    scope === undefined
      ? defaults.data === undefined
        ? undefined
        : keyDiffScope(defaults.data.scope)
      : keyDiffScope(scope);
  const behind = read !== undefined && (changes.isRefetchError || observedBehind);

  let body: ReactNode;
  if (unreadable !== undefined) {
    body = <ChangesNotice title="Changes cannot be read" detail={unreadable} />;
  } else if (read === undefined) {
    body = changes.isError ? (
      <ChangesNotice
        title="Could not read the changes"
        detail={readErrorMessage(changes.error)}
        alert
      />
    ) : (
      <ChangesNotice title="Reading the changes…" />
    );
  } else if (files.length === 0) {
    body = <ChangesNotice title="No changes" detail={describeNoChanges(read.scope)} />;
  } else {
    body = (
      <div className="changes-files" style={{ minHeight: virtual.totalSize }}>
        {virtual.lines.map((line) =>
          line.kind === "gap" ? (
            <div key={line.key} style={{ height: line.height }} />
          ) : (
            <div
              key={line.item.key}
              ref={virtual.measureElement}
              data-index={line.index}
              className="changes-file-slot"
            >
              <DiffFile
                workspaceId={workspaceId}
                checkoutId={checkoutId}
                scope={scope}
                file={line.item.file}
                listReadAt={changes.dataUpdatedAt}
                foldOverride={folds.get(line.item.key)}
                look={look}
                takeFocus={focusTarget === line.item.key}
                isViewedAt={isViewedAt}
                onSetOpen={setOpen}
                onToggleViewed={setViewed}
                onFocusTaken={clearFocusTarget}
              />
            </div>
          ),
        )}
      </div>
    );
  }

  return (
    <section
      className="changes"
      aria-label="Changes"
      onKeyDown={(event) => {
        const action = readDiffKey(event.nativeEvent);
        if (action === undefined) return;
        event.preventDefault();
        actOnKey(action);
      }}
    >
      <ChangesToolbar
        scopes={!readable || defaults.data === undefined ? [] : listDiffScopes(defaults.data)}
        shownScopeKey={shownScopeKey}
        scopeNote={defaults.data === undefined ? undefined : explainMissingBranch(defaults.data)}
        read={
          read === undefined
            ? undefined
            : { files: files.length, additions: read.additions, deletions: read.deletions }
        }
        fileListOpen={fileListOpen}
        look={look}
        staleSince={behind ? new Date(changes.dataUpdatedAt).toISOString() : undefined}
        refreshing={refreshing}
        refreshDisabled={!readable}
        onPickScope={pickScope}
        onToggleFileList={() => {
          setFileListOpen(!fileListOpen);
        }}
        onPickLayout={(next) => {
          saveLayout.mutate(next);
        }}
        onToggleWrap={() => {
          setWrap(!wrap);
        }}
        onRefresh={() => {
          void refresh(true);
        }}
      />
      {refreshError === undefined && saveLayout.error === null ? null : (
        <p className="changes-error" role="alert">
          {refreshError ?? `Could not save the layout: ${readErrorMessage(saveLayout.error)}`}
        </p>
      )}
      {read?.truncated === true ? (
        <p className="changes-cut">
          Some changes are left out: a read lists at most 500 files and 100 commits.
        </p>
      ) : null}
      {fileListOpen && files.length > 0 ? (
        <FileRows
          files={files}
          onPick={(path) => {
            // The file unfolds first, so the list is laid out with its diff before it scrolls.
            flushSync(() => {
              setOpen(path, true);
            });
            showFile(path);
          }}
        />
      ) : null}
      <div
        ref={scrollerRef}
        className="changes-scroll"
        tabIndex={0}
        aria-label="Changed files' diffs"
        onFocus={(event) => {
          setFocusedPath(
            (event.target as HTMLElement).closest<HTMLElement>("[data-file-path]")?.dataset
              .filePath,
          );
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedPath(undefined);
        }}
        {...{ [CHANGES_SCROLLER_ATTRIBUTE]: "" }}
      >
        {body}
      </div>
    </section>
  );
}

/** Renders what the surface shows in place of the diffs: a title and, below it, why. */
function ChangesNotice({
  title,
  detail,
  alert,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly alert?: boolean;
}): JSX.Element {
  return (
    <div className="changes-notice" role={alert === true ? "alert" : undefined}>
      <b>{title}</b>
      {detail === undefined ? null : <span>{detail}</span>}
    </div>
  );
}
