import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useMatch, useNavigate, useRouteContext } from "@tanstack/react-router";
import {
  findGroupRow,
  readErrorMessage,
  type GroupRow,
  type SessionPresentation,
} from "@hercule/client-core";
import { rankPaletteItems } from "@hercule/client-core/palette";
import { CORE_SAVED_QUERY_IDS } from "@hercule/contract";
import { useDoneMoves } from "../../app/done-moves";
import { isPrimaryModifierHeld } from "../../app/primary-modifier";
import { pluginsQuery, projectsQuery, type PaletteSearchSource } from "../../app/queries";
import { readThreadOpens } from "../../app/recent-threads";
import { useOpenSessionId, useReadSessionPresentation } from "../../app/session-presentation";
import type { ThreadPassage } from "../../app/thread-search";
import { SearchIcon } from "../../icons/search";
import { GlassDialog } from "../glass-dialog";
import { buildPaletteCommands } from "./palette-commands";
import { buildPaletteEntries, buildServerGroups } from "./palette-items";
import { PaletteOption, type PaletteRow } from "./palette-rows";
import { usePaletteServerSearch } from "./use-server-search";
import "./palette.css";

/** What the line that says a search failed calls each server section's search. */
const SEARCH_NAMES: Readonly<Record<PaletteSearchSource, string>> = {
  olderThreads: "older threads",
  transcripts: "transcripts",
  tasks: "tasks",
  inbox: "the Inbox",
};

/** Returns `names` as one phrase: "a", "a and b", "a, b and c". */
const joinNames = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;

/**
 * Swallows every `keydown` of Enter, before anything below the window sees it,
 * until the key is released. A row that ran from a held ⏎ closes the palette
 * and hands the focus on, and the key's auto-repeats would press whatever took
 * it. A lost `keyup` (the window blurred) ends it too, so Enter is never left dead.
 */
const swallowHeldEnter = (): void => {
  const swallow = (event: globalThis.KeyboardEvent): void => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
  };
  const release = (event: Event): void => {
    // A blur at the window itself; the focus moving between elements also reaches it.
    if (event instanceof globalThis.KeyboardEvent ? event.key !== "Enter" : event.target !== window)
      return;
    window.removeEventListener("keydown", swallow, true);
    window.removeEventListener("keyup", release, true);
    window.removeEventListener("blur", release, true);
  };
  window.addEventListener("keydown", swallow, true);
  window.addEventListener("keyup", release, true);
  window.addEventListener("blur", release, true);
};

/**
 * Returns the row of the thread `openId` in `presentation`, or `undefined`
 * when that is not an open thread of a row: a session of another kind, an
 * archived thread, or none.
 */
const findOpenThreadRow = (
  presentation: SessionPresentation,
  openId: string | null,
): GroupRow | undefined => {
  const openSession = presentation.sessions.find((session) => session.id === openId);
  return openSession?.kind === "thread" && openSession.archived === undefined
    ? findGroupRow(presentation.groupRows, openSession)
    : undefined;
};

/**
 * Renders the command palette: one box that finds a thread, a project or a
 * command, over a scrim (spec 17 §The command palette).
 *
 * The input is a combobox and keeps the focus the whole time. The list below
 * it is a listbox, and the row that ⏎ runs is the input's active descendant.
 *
 * - ↑ and ↓ move between the rows and go round at either end. Home and End
 *   jump to the first and the last row while the query is empty, and move the
 *   caret otherwise.
 * - ⏎, or a click, runs a row. ⏎ is ignored while an input method composes.
 * - Esc, or a click on the scrim, closes the palette, and the focus goes back
 *   to where it was.
 * - After every keystroke the first row is selected. The pointer selects the
 *   row it moves over, and never scrolls the list. A row of a server section
 *   that still answers earlier words is drawn but never selected, so ⏎ cannot
 *   run it.
 *
 * What the palette finds is read once when it opens: a live push neither
 * ranks again nor moves a row while it is open. With no query it lists the
 * threads the user opened last, the open one left out, and the suggested
 * commands. A query of `>` lists commands only. While there is a query that
 * is not a `>` query, the last row is "New thread: …", pinned under the list
 * so it never scrolls away, and ⌘⏎ runs it from any row. It starts a thread
 * with the text in the current project (the open thread's, or the draft's)
 * through `onOpenDraft`, and with no current project it calls
 * `onStartThread`, where the caller asks for the project.
 *
 * What the snapshot does not hold is found by the controller, in four more
 * sections below the palette's own and above "New thread: …": "Older threads"
 * (Done threads from before the sidebar's 14 days, ranked like the loaded
 * ones), "In transcripts" (the best passage of each thread, which opens the
 * thread at that passage), "Tasks" and "Inbox". One pause in
 * typing asks all four (`usePaletteServerSearch`, which holds the rules for
 * when their rows arrive). The line under the field is a status region: while
 * nothing else matches it says "Nothing matches.", that the search is slow, or
 * which one failed.
 *
 * Running a row closes the palette first, then acts, because an open modal
 * keeps the focus inside it, so the draft or the thread could not take it.
 * A thread or a passage calls `onOpenThread`, a project `onOpenDraft`, a Task
 * opens Work on it, a pull request or issue opens the Inbox on it, and a command does
 * what the shell's own action does (see `buildPaletteCommands`), among them
 * `onNewThread` and `onToggleSidebar`.
 *
 * `onClose` is called when the palette closes, whether a row ran or not. The
 * caller then unmounts it. It is called in the same task as the close, not
 * when the dialog's `close` event arrives, which a browser queues for a later
 * task: a caller that opens the palette again in between must not find it
 * still open. It can be called twice for one close.
 */
export function Palette({
  onClose,
  onNewThread,
  onStartThread,
  onOpenDraft,
  onOpenThread,
  onToggleSidebar,
}: {
  readonly onClose: () => void;
  readonly onNewThread: () => void;
  readonly onStartThread: (prompt: string) => void;
  readonly onOpenDraft: (projectId: string | undefined, prompt?: string) => void;
  readonly onOpenThread: (sessionId: string, passage?: ThreadPassage) => void;
  readonly onToggleSidebar: () => void;
}): JSX.Element {
  const { controller, bridge, appearance } = useRouteContext({ from: "/_connected" });
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const doneMoves = useDoneMoves();
  const openId = useOpenSessionId();
  const readPresentation = useReadSessionPresentation();
  const draftProjectId = useMatch({ from: "/_connected/_shell/", shouldThrow: false })?.search
    .project;

  const [snapshot] = useState(() => {
    const presentation = readPresentation();
    const projects = queryClient.getQueryData(projectsQuery(controller.client).queryKey) ?? [];
    const plugins = queryClient.getQueryData(pluginsQuery(controller.client).queryKey) ?? [];
    const row = findOpenThreadRow(presentation, openId);
    const commands = buildPaletteCommands({
      navigate,
      openNewThread: onNewThread,
      toggleSidebar: onToggleSidebar,
      saveTheme: (theme) => {
        appearance.save({ followSystem: false, theme }).catch((error: unknown) => {
          doneMoves.toasts.showFailure(`Couldn't save the theme: ${readErrorMessage(error)}`, null);
        });
      },
      openThread:
        row === undefined
          ? null
          : {
              row,
              // The thread may have been marked done elsewhere since the palette opened.
              readRow: () => findOpenThreadRow(readPresentation(), openId),
              markDone: doneMoves.markDone,
              reopen: doneMoves.reopen,
            },
    });
    const opens = readThreadOpens(controller.url);
    const members = new Map(
      presentation.groupRows.flatMap((each) => each.members).map((m) => [m.sessionId, m]),
    );
    const entries = buildPaletteEntries({
      sessions: presentation.sessions,
      members,
      projects,
      opens,
      commands,
    });
    // Where a new thread goes: the open thread's project, or the open draft's.
    const currentProjectId =
      presentation.sessions.find((session) => session.id === openId)?.projectId ??
      draftProjectId ??
      null;
    return {
      now: Date.now(),
      projects,
      plugins,
      members,
      opens,
      currentProject: projects.find((project) => project.id === currentProjectId) ?? null,
      entries,
      localKeys: new Set(entries.map((entry) => entry.key)),
      // The open thread is where the user is, so Recent leaves it out.
      withoutOpen: entries.filter((entry) => entry.key !== `thread:${openId ?? ""}`),
    };
  });
  // The element that had the focus before the palette opened, which gets it back.
  const [opener] = useState(() => document.activeElement);

  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Whether the user has moved the selection (an arrow key, Home, End or the
  // pointer) since the last keystroke.
  const [hasMovedSelection, setHasMovedSelection] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  // Whether the focus goes back to `opener` when the palette unmounts: it does
  // for Esc and for a command that leaves the screen as it is.
  const restoresOpenerRef = useRef(true);
  const listId = useId();

  useEffect(() => {
    // Which element a modal dialog focuses when it opens has changed between
    // browser versions, so the input is focused here. The dialog has opened by
    // now: a child's effects run before its parent's.
    inputRef.current?.focus();
    return () => {
      // A row that opens something hands the focus to it, which must keep it.
      if (restoresOpenerRef.current && opener instanceof HTMLElement && opener.isConnected)
        opener.focus();
    };
  }, [opener]);

  // A new query lists other rows, so the list starts at its top. The effect
  // follows the query, not the rows, which are a new array on every render.
  useLayoutEffect(() => {
    if (listRef.current !== null) listRef.current.scrollTop = 0;
  }, [query]);

  const text = query.trim();
  const commandsOnly = text.startsWith(">");
  const sectionGroups = rankPaletteItems(
    text === "" ? snapshot.withoutOpen : snapshot.entries,
    query,
    snapshot.now,
  ).map((section) => ({
    label: section.heading,
    rows: section.matches.map((match): PaletteRow => ({
      kind: "match",
      key: match.item.key,
      match,
    })),
    isStale: false,
  }));
  // The row that starts a thread with the text, always last, so it is never the
  // best match while something else matches. It is pinned under the list.
  const newThreadRow: PaletteRow | null =
    text === "" || commandsOnly
      ? null
      : {
          kind: "new-thread",
          key: "new-thread",
          text,
          projectName: snapshot.currentProject?.name ?? null,
        };
  // The ranker drops what the words do not match, so a controller that ignores
  // `text` and answers every thread shows nothing wrong. Nothing the palette
  // already lists is shown twice.
  const search = usePaletteServerSearch(controller.client, commandsOnly ? "" : text);
  const serverGroups = buildServerGroups(search.sections, snapshot, query);
  const listGroups = [...sectionGroups, ...serverGroups];
  const rows: readonly PaletteRow[] = [
    ...listGroups.flatMap((group) => group.rows),
    ...(newThreadRow === null ? [] : [newThreadRow]),
  ];
  // A server section keeps its last rows until the answer for the typed words
  // replaces them. Those rows are drawn, but the keyboard never selects or
  // runs them, so ⏎ never opens something the user's words no longer ask for.
  const staleKeys = new Set(
    listGroups.filter((group) => group.isStale).flatMap((group) => group.rows.map((r) => r.key)),
  );
  const choices = rows.filter((row) => !staleKeys.has(row.key));
  // Whether anything but New thread answers the typed words, which is what the status line is about.
  const hasCurrentMatches = choices.some((row) => row.kind !== "new-thread");
  // The selection is pinned to a row the moment the query changes, and what
  // arrives later (the server sections) is added around it without moving it:
  // only the user's own keystroke, arrow or pointer moves the selection, or a
  // commit that takes the selected row away, which selects the first row.
  // The one exception is the New thread row, below.
  if (choices.length > 0 && !choices.some((row) => row.key === selectedKey))
    setSelectedKey(choices[0]!.key);
  let selected = choices.find((row) => row.key === selectedKey);
  // Typing fast leaves nothing but the New thread row to select, and the
  // answers come in above it. Unless the user has moved the selection, the
  // first answers move it to the best row of theirs, as slower typing, which
  // finds that row selected already, gets.
  if (search.hasCommitted && !hasMovedSelection && selected?.kind === "new-thread") {
    const best = choices.find((row) => row.kind !== "new-thread");
    if (best !== undefined) {
      setSelectedKey(best.key);
      selected = best;
    }
  }
  const selectedIndex = selected === undefined ? 0 : rows.indexOf(selected);
  const buildRowId = (index: number): string => `${listId}-${String(index)}`;

  // Closing the dialog gave the focus back to the element that had it, which
  // is on the screen the user just left. A screen that opened and took the
  // focus keeps it.
  const releaseOpenerWhenOpened = (opened: Promise<void> | void): void => {
    void Promise.resolve(opened).then(() => {
      if (opener instanceof HTMLElement && document.activeElement === opener) opener.blur();
    });
  };

  // Closes the dialog and tells the caller at once, because the dialog's own
  // `close` event comes in a later task.
  const close = (): void => {
    dialogRef.current?.close();
    onClose();
  };

  const runRow = (row: PaletteRow): void => {
    restoresOpenerRef.current = false;
    close();
    switch (row.kind) {
      case "new-thread":
        if (snapshot.currentProject === null) onStartThread(row.text);
        else onOpenDraft(snapshot.currentProject.id, row.text);
        return;
      case "passage":
        onOpenThread(row.passage.sessionId, row.passage);
        return;
      case "task":
        releaseOpenerWhenOpened(navigate({ to: "/work", search: { task: row.task.id } }));
        return;
      case "thing":
        releaseOpenerWhenOpened(
          navigate({
            to: "/inbox",
            search: { list: CORE_SAVED_QUERY_IDS.everything, thing: row.thing.ref },
          }),
        );
        return;
      case "match":
        break;
    }
    const { item } = row.match;
    switch (item.kind) {
      case "thread":
        onOpenThread(item.sessionId);
        return;
      case "project":
        onOpenDraft(item.projectId);
        return;
      case "command": {
        const { effect, run } = item.command;
        if (effect === "stays") restoresOpenerRef.current = true;
        const done = run();
        if (effect === "leaves") releaseOpenerWhenOpened(done);
        return;
      }
    }
  };

  const selectRow = (row: PaletteRow): void => {
    const index = rows.indexOf(row);
    setSelectedKey(row.key);
    setHasMovedSelection(true);
    // The first row sits under its section's heading, which "nearest" would
    // leave scrolled away, so the list goes to its top instead. The row is
    // drawn already, so it is found before the selection renders.
    if (index === 0 && listRef.current !== null) listRef.current.scrollTop = 0;
    else document.getElementById(buildRowId(index))?.scrollIntoView({ block: "nearest" });
  };

  // Selects the row `key` when the pointer has moved since the last time it was
  // seen over a row. A list that draws again under a pointer that lies still
  // makes the browser send the same position again, which must not take the
  // selection from the keyboard.
  const selectOnPointerMove = (
    event: { readonly clientX: number; readonly clientY: number },
    key: string,
  ): void => {
    const last = pointerRef.current;
    if (last?.x === event.clientX && last.y === event.clientY) return;
    pointerRef.current = { x: event.clientX, y: event.clientY };
    if (staleKeys.has(key)) return;
    setSelectedKey(key);
    setHasMovedSelection(true);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        event.preventDefault();
        if (choices.length > 0) {
          const step = event.key === "ArrowDown" ? 1 : -1;
          const at = selected === undefined ? 0 : choices.indexOf(selected);
          selectRow(choices[(at + step + choices.length) % choices.length]!);
        }
        return;
      case "Home":
      case "End":
        // With text in the input, the keys move the caret as they do in any input.
        if (query !== "") return;
        event.preventDefault();
        if (choices.length > 0)
          selectRow(event.key === "Home" ? choices[0]! : choices[choices.length - 1]!);
        return;
      case "Enter": {
        // ⌘⏎ is also Thread › Send, which a handled key never reaches.
        event.preventDefault();
        // A held key would run the row again and again.
        if (event.repeat) return;
        const row = isPrimaryModifierHeld(event, bridge.platform) ? newThreadRow : selected;
        if (row !== null && row !== undefined) {
          runRow(row);
          swallowHeldEnter();
        }
        return;
      }
    }
  };

  const renderOption = (row: PaletteRow): JSX.Element => {
    const index = rows.indexOf(row);
    return (
      <PaletteOption
        key={row.key}
        id={buildRowId(index)}
        row={row}
        selected={index === selectedIndex}
        platform={bridge.platform}
        plugins={snapshot.plugins}
        onSelect={(event) => {
          selectOnPointerMove(event, row.key);
        }}
        onRun={() => {
          runRow(row);
        }}
      />
    );
  };

  return (
    <GlassDialog
      dialogRef={dialogRef}
      className="palette"
      label="Search"
      onClose={onClose}
      onCloseRequest={close}
    >
      <div className="palette-field">
        <SearchIcon />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          className="palette-input"
          placeholder="Search threads, projects and commands"
          aria-label="Search"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={listId}
          aria-activedescendant={selected === undefined ? undefined : buildRowId(selectedIndex)}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedKey(null);
            setHasMovedSelection(false);
          }}
          onKeyDown={handleKeyDown}
        />
      </div>
      <p role="status" className="palette-empty">
        {text === "" || hasCurrentMatches
          ? null
          : commandsOnly
            ? "No commands match."
            : search.failed.length > 0
              ? `Could not search ${joinNames(search.failed.map((source) => SEARCH_NAMES[source]))}.`
              : search.isSlow
                ? "Searching…"
                : listGroups.length > 0
                  ? null
                  : "Nothing matches."}
      </p>
      <div
        id={listId}
        role="listbox"
        aria-label="Results"
        className="palette-results"
        hidden={rows.length === 0}
      >
        <div ref={listRef} className="pop-sec palette-list" hidden={listGroups.length === 0}>
          {listGroups.map((group, groupIndex) => {
            const headingId = `${listId}-group-${String(groupIndex)}`;
            return (
              <div key={group.label} role="group" aria-labelledby={headingId}>
                <div id={headingId} className="q-h">
                  {group.label}
                </div>
                {group.rows.map(renderOption)}
              </div>
            );
          })}
        </div>
        {newThreadRow === null ? null : (
          <div className="pop-sec palette-pinned" role="group" aria-label="New thread">
            {renderOption(newThreadRow)}
          </div>
        )}
      </div>
    </GlassDialog>
  );
}
