import { useEffect, useState } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import {
  MAX_SEARCH_TEXT_LENGTH,
  type InboxThing,
  type Passage,
  type Session,
  type Task,
} from "@hercule/contract";
import {
  PALETTE_SEARCH_NAMES,
  paletteInboxQuery,
  paletteOlderThreadsQuery,
  paletteTasksQuery,
  paletteTranscriptsQuery,
  type PaletteSearchSource,
} from "../../app/queries";

/** How long typing must stop before the searches are sent, in milliseconds. */
const TYPING_PAUSE_MS = 180;

/** How long the searches may be pending, counted from the last keystroke, before they are called slow. */
const SLOW_SEARCH_MS = 400;

/** How long after the typing pause the answers that are in are listed, whether the others have come or not. */
const COMMIT_AFTER_MS = 600;

/** The sections in the order a commit lists them. */
const SOURCES: readonly PaletteSearchSource[] = ["olderThreads", "transcripts", "tasks", "inbox"];

/** The kind of row each server section lists. */
interface RowOf {
  readonly olderThreads: Session;
  readonly transcripts: Passage;
  readonly tasks: Task;
  readonly inbox: InboxThing;
}

/** The rows a search found for the words `text`, which a row may mark. */
interface Answer<Row> {
  readonly text: string;
  readonly rows: readonly Row[];
}

/** What the palette lists in one server section, with the source it comes from. */
export type ServerSection = {
  readonly [S in PaletteSearchSource]: { readonly source: S } & Answer<RowOf[S]>;
}[PaletteSearchSource];

/** What `usePaletteServerSearch` returns. */
export interface PaletteServerSearch {
  /** The sections to list under the palette's own, top to bottom. A section may hold no rows. */
  readonly sections: readonly ServerSection[];
  /** True once the searches for the words have been pending longer than 400 ms. */
  readonly isSlow: boolean;
  /** The names of the searches for the words that failed, such as "tasks". */
  readonly failed: readonly string[];
}

/** What the palette holds: the rows of the last commit, and of what arrived after it. */
interface Held {
  /** The words of the pause last committed. */
  readonly text: string;
  /** The answers of the older-thread searches the words still start with, oldest first. */
  readonly older: readonly Answer<Session>[];
  readonly transcripts: Answer<Passage>;
  readonly tasks: Answer<Task>;
  readonly inbox: Answer<InboxThing>;
  /** The sections listed, top to bottom. */
  readonly order: readonly PaletteSearchSource[];
}

const NO_ROWS: readonly never[] = [];
const NO_ANSWER = { text: "", rows: NO_ROWS };
const EMPTY_HELD: Held = {
  text: "",
  older: [],
  transcripts: NO_ANSWER,
  tasks: NO_ANSWER,
  inbox: NO_ANSWER,
  order: [],
};

/** Returns whether the words are worth a search of what was said in transcripts: one of them has 3 letters or digits. */
const isTranscriptSearchable = (text: string): boolean => /[\p{L}\p{N}]{3}/u.test(text);

/** Returns the answer a settled search makes in place of `before`: a pending one leaves it, a failed one empties it. */
const take = <Row>(
  before: Answer<Row>,
  text: string,
  search: UseQueryResult<readonly Row[]>,
): Answer<Row> =>
  search.isFetching || (search.data ?? NO_ROWS) === before.rows
    ? before
    : { text, rows: search.data ?? NO_ROWS };

/**
 * Returns `held` with what the searches for the words `text` have settled
 * with, or `held` itself when that is nothing new. A commit lists the
 * sections that have rows in the fixed order. After it, a section that newly
 * has rows goes to the bottom, and one already listed keeps its place.
 */
const absorb = (
  held: Held,
  text: string,
  [olderThreads, transcripts, tasks, inbox]: readonly [
    UseQueryResult<readonly Session[]>,
    UseQueryResult<readonly Passage[]>,
    UseQueryResult<readonly Task[]>,
    UseQueryResult<readonly InboxThing[]>,
  ],
  isCommit: boolean,
): Held => {
  const kept = held.older.filter((answer) => text.startsWith(answer.text));
  const isNewOlder =
    !olderThreads.isFetching && olderThreads.isSuccess && kept.at(-1)?.rows !== olderThreads.data;
  const next = {
    text,
    older: isNewOlder
      ? [...kept, { text, rows: olderThreads.data }]
      : kept.length === held.older.length
        ? held.older
        : kept,
    transcripts: take(held.transcripts, text, transcripts),
    tasks: take(held.tasks, text, tasks),
    inbox: take(held.inbox, text, inbox),
  };
  const withRows = SOURCES.filter((source) =>
    source === "olderThreads"
      ? next.older.some((answer) => answer.rows.length > 0)
      : next[source].rows.length > 0,
  );
  const added = withRows.filter((source) => !held.order.includes(source));
  const order = isCommit ? withRows : added.length === 0 ? held.order : [...held.order, ...added];
  const isSame =
    !isCommit &&
    order === held.order &&
    Object.entries(next).every(([key, value]) => value === held[key as keyof Held]);
  return isSame ? held : { ...next, order };
};

/** Returns the sections `held` lists for the words `wanted` the user has typed, top to bottom. */
const listSections = (held: Held, wanted: string): ServerSection[] =>
  held.order.map((source): ServerSection => {
    switch (source) {
      case "olderThreads": {
        // An answer stays while the words only grow, so a narrowing list does not blink.
        const sessions = held.older
          .filter((answer) => wanted.startsWith(answer.text))
          .flatMap((answer) => answer.rows);
        return {
          source,
          text: wanted,
          rows: [...new Map(sessions.map((s) => [s.id, s])).values()],
        };
      }
      case "transcripts":
        return { source, ...held.transcripts };
      case "tasks":
        return { source, ...held.tasks };
      case "inbox":
        return { source, ...held.inbox };
    }
  });

/**
 * Returns whether `key` has stayed non-empty for `ms` milliseconds. An empty
 * `key` is never elapsed, and a changed `key` starts again.
 */
const useElapsed = (key: string, ms: number): boolean => {
  const [elapsedKey, setElapsedKey] = useState("");
  useEffect(() => {
    if (key === "") return;
    const timer = setTimeout(() => {
      setElapsedKey(key);
    }, ms);
    return () => {
      clearTimeout(timer);
      setElapsedKey("");
    };
  }, [key, ms]);
  return key !== "" && elapsedKey === key;
};

/**
 * Searches the controller for what the palette lists under its own sections,
 * for the words `text`: Done Threads from before the sidebar's 14 days, what
 * was said in Threads, Tasks, and the Inbox. Pass an empty string when nothing
 * is to be searched. Text longer than the controller accepts is not searched.
 *
 * - One pause of 180 ms in typing sends the searches, up to four; a keystroke
 *   sends none. A newer pause aborts the older requests, and clearing `text`
 *   drops everything. Transcripts are searched only when a word of `text` has
 *   3 letters or digits.
 * - The answers of one pause are listed together, once every search has
 *   settled or 600 ms after the pause, in the order of `SOURCES`. After that a
 *   section that newly has rows goes to the bottom, and a listed one keeps its
 *   place. Until the next commit a section keeps its last rows.
 * - Older threads also keeps the answers whose words `text` still starts with,
 *   which the palette's own ranker checks again, so a Thread it still matches
 *   never vanishes when the answer for longer words arrives without it.
 * - A failed search is logged once (by its query), lists no rows, and is named
 *   in `failed`.
 */
export const usePaletteServerSearch = (
  client: HerculeClient,
  text: string,
): PaletteServerSearch => {
  const wanted = text.length <= MAX_SEARCH_TEXT_LENGTH ? text : "";
  // The words the searches are for: `wanted` once typing has paused.
  const [pausedText, setPausedText] = useState("");
  useEffect(() => {
    if (wanted === pausedText) return;
    const timer = setTimeout(() => {
      setPausedText(wanted);
    }, TYPING_PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [wanted, pausedText]);
  // Cleared words end the searches now, so the next words never meet the old rows.
  if (wanted === "" && pausedText !== "") setPausedText("");

  const searched = pausedText === "" ? undefined : pausedText;
  const [olderThreads, transcripts, tasks, inbox] = useQueries({
    queries: [
      paletteOlderThreadsQuery(client, searched),
      paletteTranscriptsQuery(
        client,
        searched !== undefined && isTranscriptSearchable(searched) ? searched : undefined,
      ),
      paletteTasksQuery(client, searched),
      paletteInboxQuery(client, searched),
    ],
  });
  const searches = [olderThreads, transcripts, tasks, inbox] as const;
  const hasAllSettled = searches.every((search) => !search.isFetching);
  const isDeadlinePast = useElapsed(searched ?? "", COMMIT_AFTER_MS);

  const [held, setHeld] = useState(EMPTY_HELD);
  if (wanted === "" && held !== EMPTY_HELD) setHeld(EMPTY_HELD);
  if (searched !== undefined) {
    const isCommit = held.text !== searched && (hasAllSettled || isDeadlinePast);
    if (isCommit || held.text === searched) {
      const next = absorb(held, searched, searches, isCommit);
      if (next !== held) setHeld(next);
    }
  }

  const isPending = wanted !== "" && !(searched === wanted && hasAllSettled);
  const isSlow = useElapsed(isPending ? wanted : "", SLOW_SEARCH_MS);

  return {
    sections: wanted === "" ? [] : listSections(held, wanted),
    isSlow,
    failed:
      wanted !== "" && held.text === wanted
        ? SOURCES.filter((_, index) => searches[index]!.isError).map(
            (source) => PALETTE_SEARCH_NAMES[source],
          )
        : [],
  };
};
