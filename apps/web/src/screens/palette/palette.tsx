import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useNavigate, useMatch } from "@tanstack/react-router";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { formatAge, queryKeys, type HerculeClient } from "@hercule/client-core";
import {
  buildPaletteThreadAndProjectItems,
  rankPaletteItems,
  readPaletteCorpus,
  type PaletteItem,
  type PaletteMatch,
  type PaletteProjectItem,
  type PaletteThreadItem,
} from "@hercule/client-core/palette";
import { cn, useScrimGutter } from "@hercule/ui";
import { Keycap } from "../keycap";
import { ProjectDot } from "../project-dot";

/** A command of the palette: the words that find it and what it does. */
export interface PaletteCommand {
  readonly key: string;
  readonly title: string;
  /** Other words that find the command. */
  readonly keywords?: readonly string[];
  /** Whether the command is listed while the query is empty. */
  readonly suggested?: boolean;
  readonly run: () => void;
}

interface CommandItem extends PaletteItem {
  readonly kind: "command";
  readonly command: PaletteCommand;
}

type Entry = PaletteThreadItem | PaletteProjectItem | CommandItem;

/**
 * Reads what one opening of the palette finds Threads and projects in: every
 * page of the Threads that are not archived and of the projects, whatever the
 * sidebar has read. Each opening has its own key, so it never starts from an
 * earlier opening's rows, and nothing reads it again while it is open. It
 * leaves the cache when the palette closes, which aborts a read still under
 * way, so no further page is asked for. A failed read is not retried: the
 * palette says so, and the next opening reads again.
 */
const paletteCorpusQuery = (client: HerculeClient, openedAt: number) =>
  queryOptions({
    queryKey: queryKeys.paletteCorpus(openedAt),
    queryFn: ({ signal }) => readPaletteCorpus(client, signal),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });

/**
 * Renders the command palette: one field that finds a Thread, a project or a
 * command, over a scrim, in the style of the project picker. The ranking is
 * the desktop app's, from `@hercule/client-core/palette`.
 *
 * The field is a combobox and keeps the focus the whole time; the list under
 * it is a listbox, and the row ⏎ runs is the field's active descendant.
 *
 * - ↑ and ↓ move between the rows and go round at either end. Home and End
 *   jump to the first and the last row while the query is empty, and move
 *   the caret otherwise. Tab does nothing, so the focus never leaves.
 * - ⏎, or a click, runs a row. Keys are ignored while an input method composes.
 * - Esc, or a click on the scrim, closes the palette, and the focus goes back
 *   to the element that had it. Esc here is the palette's alone: nothing
 *   under the scrim hears it.
 * - After every keystroke the first row is selected; the pointer selects the
 *   row it moves over.
 *
 * With no query it lists the Threads active last, the open one left out, and
 * the suggested commands. A query that starts with `>` lists commands only.
 * A Thread opens it, a project opens a draft in it, and a command does what
 * `commands` says. Running a row calls `onClose` first; the focus then goes
 * where the row takes it, not back.
 *
 * Each opening reads afresh what it finds, and keeps that read while it is
 * open, so a push never moves a row under the pointer. Until the read is
 * there it finds the commands alone, and says it is reading.
 */
export function Palette({
  client,
  commands,
  onClose,
}: {
  readonly client: HerculeClient;
  readonly commands: readonly PaletteCommand[];
  readonly onClose: () => void;
}): JSX.Element {
  const navigate = useNavigate();
  const openId =
    useMatch({ from: "/_shell/threads/$sessionId", shouldThrow: false })?.params.sessionId ?? null;
  const [now] = useState(() => Date.now());
  const corpus = useQuery(paletteCorpusQuery(client, now));
  // The element that had the focus before the palette opened, which gets it back.
  const [opener] = useState(() => document.activeElement);
  const restoresOpenerRef = useRef(true);
  useScrimGutter(true);

  // One array per read, so the ranker folds each item's words only once.
  const read = corpus.data;
  const entries = useMemo((): readonly Entry[] => {
    const found =
      read === undefined ? [] : buildPaletteThreadAndProjectItems(read.threads, read.projects);
    return [
      ...found,
      ...commands.map((command): CommandItem => ({
        key: `command:${command.key}`,
        kind: "command",
        title: command.title,
        ...(command.keywords === undefined ? {} : { keywords: command.keywords }),
        ...(command.suggested === undefined ? {} : { suggested: command.suggested }),
        command,
      })),
    ];
  }, [read, commands]);
  const withoutOpen = useMemo(
    () => entries.filter((entry) => entry.key !== `thread:${openId ?? ""}`),
    [entries, openId],
  );

  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const listId = useId();

  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      if (restoresOpenerRef.current && opener instanceof HTMLElement && opener.isConnected)
        opener.focus();
    };
  }, [opener]);

  // A new query lists other rows, so the list starts at its top.
  useLayoutEffect(() => {
    if (listRef.current !== null) listRef.current.scrollTop = 0;
  }, [query]);

  const text = query.trim();
  const sections = rankPaletteItems(text === "" ? withoutOpen : entries, query, now);
  const rows = sections.flatMap((section) => section.matches);
  const selected = rows.find((row) => row.item.key === selectedKey) ?? rows[0];
  const selectedIndex = selected === undefined ? -1 : rows.indexOf(selected);
  const buildRowId = (index: number): string => `${listId}-${String(index)}`;

  const close = (): void => {
    onClose();
  };

  const runRow = ({ item }: PaletteMatch<Entry>): void => {
    restoresOpenerRef.current = false;
    close();
    switch (item.kind) {
      case "thread":
        void navigate({ to: "/threads/$sessionId", params: { sessionId: item.sessionId } });
        return;
      case "project":
        void navigate({ to: "/threads/new", search: { project: item.projectId } });
        return;
      case "command":
        item.command.run();
        return;
    }
  };

  const selectRow = (index: number): void => {
    const row = rows[index];
    if (row === undefined) return;
    setSelectedKey(row.item.key);
    // The first row sits under its section's heading, which "nearest" would
    // leave scrolled away, so the list goes to its top instead.
    if (index === 0 && listRef.current !== null) listRef.current.scrollTop = 0;
    else document.getElementById(buildRowId(index))?.scrollIntoView({ block: "nearest" });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      case "Tab":
        event.preventDefault();
        return;
      case "ArrowDown":
      case "ArrowUp":
        event.preventDefault();
        if (rows.length > 0)
          selectRow(
            (selectedIndex + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length,
          );
        return;
      case "Home":
      case "End":
        if (query !== "") return;
        event.preventDefault();
        selectRow(event.key === "Home" ? 0 : rows.length - 1);
        return;
      case "Enter":
        event.preventDefault();
        if (!event.repeat && selected !== undefined) runRow(selected);
        return;
    }
  };

  const commandsOnly = text.startsWith(">");
  const status = commandsOnly
    ? rows.length === 0
      ? "No commands match."
      : null
    : corpus.isPending
      ? "Reading threads…"
      : corpus.isError
        ? "Could not read threads and projects. Close and open again to retry."
        : text !== "" && rows.length === 0
          ? "Nothing matches."
          : null;

  return createPortal(
    <div
      className="fixed inset-0 z-40 flex justify-center bg-scrim pt-[14vh]"
      onClick={close}
      data-command-palette=""
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        // A press anywhere on the card keeps the focus in the field.
        onMouseDown={(event) => {
          if (event.target !== inputRef.current) event.preventDefault();
        }}
        onClick={(event) => {
          event.stopPropagation();
        }}
        className="flex h-fit max-h-[72vh] w-[600px] max-w-[92vw] flex-col rounded-card border border-line bg-raised shadow-lift"
      >
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Search"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={listId}
          aria-activedescendant={selected === undefined ? undefined : buildRowId(selectedIndex)}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Search threads, projects and commands"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedKey(null);
          }}
          onKeyDown={handleKeyDown}
          className="w-full border-b border-line-soft bg-transparent px-4 py-3 text-lead text-ink outline-none placeholder:text-faint"
        />
        <p role="status" className="px-4 py-3 text-meta text-muted empty:hidden">
          {status}
        </p>
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Results"
          className={cn("min-h-0 overflow-y-auto p-1.5", rows.length === 0 && "hidden")}
        >
          {sections.map((section) => {
            const headingId = `${listId}-${section.heading}`;
            return (
              <div key={section.heading} role="group" aria-labelledby={headingId}>
                <div
                  id={headingId}
                  className="px-2 pt-2 pb-1 text-label font-emph tracking-[0.1em] text-faint uppercase"
                >
                  {section.heading}
                </div>
                {section.matches.map((match) => {
                  const index = rows.indexOf(match);
                  return (
                    <PaletteOption
                      key={match.item.key}
                      id={buildRowId(index)}
                      match={match}
                      selected={index === selectedIndex}
                      now={now}
                      onPointerMove={(event) => {
                        // A list drawn again under a still pointer sends the
                        // same position again, which must not take the
                        // selection from the keyboard.
                        const last = pointerRef.current;
                        if (last?.x === event.clientX && last.y === event.clientY) return;
                        pointerRef.current = { x: event.clientX, y: event.clientY };
                        setSelectedKey(match.item.key);
                      }}
                      onRun={() => {
                        runRow(match);
                      }}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-x-3.5 gap-y-1 border-t border-line-soft px-3.5 pt-2 pb-2 text-[11.5px] text-faint">
          <span>
            <Keycap>↑↓</Keycap>Navigate
          </span>
          <span>
            <Keycap>⏎</Keycap>Open
          </span>
          <span>
            <Keycap>&gt;</Keycap>Commands only
          </span>
          <span>
            <Keycap>Esc</Keycap>Close
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Renders `title` with the parts at `ranges` in the emphasised weight. */
function renderTitle(
  title: string,
  ranges: PaletteMatch<Entry>["titleRanges"],
): ReadonlyArray<JSX.Element | string> {
  const parts: Array<JSX.Element | string> = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(title.slice(at, start));
    parts.push(
      <mark key={start} className="bg-transparent font-emph text-ink">
        {title.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (at < title.length) parts.push(title.slice(at));
  return parts;
}

/**
 * One row of the palette: a Thread with its project and its age, a project
 * with its dot, or a command. Every row keeps the marker column, empty but on
 * a project, so all titles start at one x.
 */
function PaletteOption({
  id,
  match,
  selected,
  now,
  onPointerMove,
  onRun,
}: {
  readonly id: string;
  readonly match: PaletteMatch<Entry>;
  readonly selected: boolean;
  readonly now: number;
  readonly onPointerMove: (event: { readonly clientX: number; readonly clientY: number }) => void;
  readonly onRun: () => void;
}): JSX.Element {
  const { item } = match;
  const detail =
    item.kind === "thread"
      ? [item.role, item.projectName].filter((part) => part !== null && part !== undefined)
      : [];
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      onPointerMove={onPointerMove}
      onClick={onRun}
      className={cn(
        "grid cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 rounded-[6px] px-2 py-[6px] text-row",
        selected ? "bg-line-soft text-ink" : "text-muted",
      )}
    >
      {item.kind === "project" ? (
        <ProjectDot tone={item.tone} />
      ) : (
        <span aria-hidden="true" className="w-2.5" />
      )}
      <span className="min-w-0 truncate">
        <span className="text-ink">{renderTitle(item.title, match.titleRanges)}</span>
        {detail.length === 0 ? null : (
          <span className="ml-2 text-meta text-faint">{detail.join(" · ")}</span>
        )}
      </span>
      <span className="shrink-0 font-mono text-[11px] text-faint">
        {item.kind === "thread"
          ? formatAge(item.lastActivityAt, new Date(now))
          : item.kind === "project"
            ? "new thread"
            : null}
      </span>
    </div>
  );
}
