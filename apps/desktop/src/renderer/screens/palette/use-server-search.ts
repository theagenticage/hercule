import { useEffect, useMemo, useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { hasSearchWordOfLength } from "@hercule/client-core/palette";
import {
  MAX_SEARCH_TEXT_LENGTH,
  MAX_SEARCH_WORDS,
  splitSearchWords,
  type InboxThing,
  type Passage,
  type Session,
  type Task,
} from "@hercule/contract";
import {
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

/**
 * The fewest letters or digits the longest word of the text needs for the
 * search of transcripts to be sent. The controller matches a word as the start
 * of a word, and a shorter one finds a flood of passages.
 */
const MIN_TRANSCRIPT_WORD_LENGTH = 3;

/**
 * The fewest letters or digits the longest word of the text needs for the
 * searches of Tasks and the Inbox to be sent. The controller matches a word of
 * one character as a whole word only, which finds little.
 */
const MIN_TASK_WORD_LENGTH = 2;

/** The sections in the order a commit lists them. */
const SOURCES: readonly PaletteSearchSource[] = ["olderThreads", "transcripts", "tasks", "inbox"];

/** The kind of row each server section lists. */
interface SectionRow {
  readonly olderThreads: Session;
  readonly transcripts: Passage;
  readonly tasks: Task;
  readonly inbox: InboxThing;
}

/** The searches of one pause, by the section they fill. */
type Searches = {
  readonly [S in PaletteSearchSource]: UseQueryResult<readonly SectionRow[S][]>;
};

/** The rows a search found for the words `text`, which a row may mark. */
interface Answer<Row> {
  readonly text: string;
  readonly rows: readonly Row[];
}

/** What the palette lists in one server section, with the source it comes from. */
export type ServerSection = {
  readonly [S in PaletteSearchSource]: {
    readonly source: S;
    /**
     * True while the rows answer words other than the ones typed: a section
     * keeps its last rows until the answer for the new words replaces them.
     * Older threads is never stale, because the palette ranks its rows against
     * the typed words itself.
     */
    readonly isStale: boolean;
  } & Answer<SectionRow[S]>;
}[PaletteSearchSource];

/** What `usePaletteServerSearch` returns. */
export interface PaletteServerSearch {
  /** The sections to list under the palette's own, top to bottom. A section may hold no rows. */
  readonly sections: readonly ServerSection[];
  /** True once the answers for the words are listed: the pause's first commit has happened. */
  readonly hasCommitted: boolean;
  /** True once the searches for the words have been pending longer than 400 ms. */
  readonly isSlow: boolean;
  /** The sections whose search for the words failed. */
  readonly failed: readonly PaletteSearchSource[];
}

/** What the palette holds: the rows of the last commit, and of what arrived after it. */
interface ListedSections {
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
const EMPTY_LISTING: ListedSections = {
  text: "",
  older: [],
  transcripts: NO_ANSWER,
  tasks: NO_ANSWER,
  inbox: NO_ANSWER,
  order: [],
};

/** Returns the answer a settled search makes in place of `before`: a pending one leaves it, a failed one empties it. */
const replaceSettledAnswer = <Row>(
  before: Answer<Row>,
  text: string,
  search: UseQueryResult<readonly Row[]>,
): Answer<Row> =>
  search.isFetching || (search.data ?? NO_ROWS) === before.rows
    ? before
    : { text, rows: search.data ?? NO_ROWS };

/**
 * Returns `listed` with what the searches for the words `text` have settled
 * with, or `listed` itself when that is nothing new. A commit lists the
 * sections that have rows in the fixed order. After it, a section that newly
 * has rows goes to the bottom, and one already listed keeps its place.
 */
const applySettledSearches = (
  listed: ListedSections,
  text: string,
  searches: Searches,
  isCommit: boolean,
): ListedSections => {
  const kept = listed.older.filter((answer) => text.startsWith(answer.text));
  const { olderThreads } = searches;
  const isNewOlder =
    !olderThreads.isFetching && olderThreads.isSuccess && kept.at(-1)?.rows !== olderThreads.data;
  const next = {
    text,
    older: isNewOlder
      ? [...kept, { text, rows: olderThreads.data }]
      : kept.length === listed.older.length
        ? listed.older
        : kept,
    transcripts: replaceSettledAnswer(listed.transcripts, text, searches.transcripts),
    tasks: replaceSettledAnswer(listed.tasks, text, searches.tasks),
    inbox: replaceSettledAnswer(listed.inbox, text, searches.inbox),
  };
  const withRows = SOURCES.filter((source) =>
    source === "olderThreads"
      ? next.older.some((answer) => answer.rows.length > 0)
      : next[source].rows.length > 0,
  );
  const added = withRows.filter((source) => !listed.order.includes(source));
  const order = isCommit
    ? withRows
    : added.length === 0
      ? listed.order
      : [...listed.order, ...added];
  const isSame =
    !isCommit &&
    order === listed.order &&
    next.older === listed.older &&
    next.transcripts === listed.transcripts &&
    next.tasks === listed.tasks &&
    next.inbox === listed.inbox &&
    text === listed.text;
  return isSame ? listed : { ...next, order };
};

/** Returns the sections `listed` lists for the words `wanted` the user has typed, top to bottom. */
const buildSections = (listed: ListedSections, wanted: string): ServerSection[] =>
  listed.order.map((source): ServerSection => {
    switch (source) {
      case "olderThreads": {
        // An answer stays while the words only grow, so a narrowing list does not blink.
        const sessions = listed.older
          .filter((answer) => wanted.startsWith(answer.text))
          .flatMap((answer) => answer.rows);
        return {
          source,
          isStale: false,
          text: wanted,
          rows: [...new Map(sessions.map((s) => [s.id, s])).values()],
        };
      }
      case "transcripts":
        return { source, isStale: listed.transcripts.text !== wanted, ...listed.transcripts };
      case "tasks":
        return { source, isStale: listed.tasks.text !== wanted, ...listed.tasks };
      case "inbox":
        return { source, isStale: listed.inbox.text !== wanted, ...listed.inbox };
    }
  });

/**
 * Returns whether `key` has stayed non-empty for `ms` milliseconds. An empty
 * `key` has never stayed, and a changed `key` starts again.
 */
const useHasStayedFor = (key: string, ms: number): boolean => {
  const [stayedKey, setStayedKey] = useState("");
  useEffect(() => {
    if (key === "") return;
    const timer = setTimeout(() => {
      setStayedKey(key);
    }, ms);
    return () => {
      clearTimeout(timer);
      setStayedKey("");
    };
  }, [key, ms]);
  return key !== "" && stayedKey === key;
};

/**
 * Searches the controller for what the palette lists under its own sections,
 * for the words `text`: Done Threads from before the sidebar's 14 days, what
 * was said in Threads, Tasks, and the Inbox. Pass an empty string when nothing
 * is to be searched. Text longer than the controller accepts, in characters or
 * in words, is not searched.
 *
 * - One pause of 180 ms in typing sends the searches, up to four; a keystroke
 *   sends none. A newer pause aborts the older requests, and clearing `text`
 *   drops everything. Transcripts are searched only when a word of `text` has
 *   3 letters or digits, Tasks and the Inbox when one has 2.
 * - The answers of one pause are listed together, once every search has
 *   settled or 600 ms after the pause, in the order of `SOURCES`. After that a
 *   section that newly has rows goes to the bottom, and a listed one keeps its
 *   place. Nothing is listed or added for words other than the ones typed now,
 *   so an answer that comes back while the user types on waits for the next pause.
 * - Until the next commit a section keeps its last rows, marked `isStale`
 *   while they answer other words than `text`.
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
  const wanted =
    text.length <= MAX_SEARCH_TEXT_LENGTH && splitSearchWords(text).length <= MAX_SEARCH_WORDS
      ? text
      : "";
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
  const searches: Searches = {
    olderThreads: useQuery(paletteOlderThreadsQuery(client, searched)),
    transcripts: useQuery(
      paletteTranscriptsQuery(
        client,
        searched !== undefined && hasSearchWordOfLength(searched, MIN_TRANSCRIPT_WORD_LENGTH)
          ? searched
          : undefined,
      ),
    ),
    tasks: useQuery(
      paletteTasksQuery(
        client,
        searched !== undefined && hasSearchWordOfLength(searched, MIN_TASK_WORD_LENGTH)
          ? searched
          : undefined,
      ),
    ),
    inbox: useQuery(
      paletteInboxQuery(
        client,
        searched !== undefined && hasSearchWordOfLength(searched, MIN_TASK_WORD_LENGTH)
          ? searched
          : undefined,
      ),
    ),
  };
  const hasAllSettled = SOURCES.every((source) => !searches[source].isFetching);
  const isDeadlinePast = useHasStayedFor(searched ?? "", COMMIT_AFTER_MS);

  const [listed, setListed] = useState(EMPTY_LISTING);
  if (wanted === "" && listed !== EMPTY_LISTING) setListed(EMPTY_LISTING);
  // The searches may be for words the user has typed past, whose answers the
  // list must not take in: they are for the next pause.
  if (searched !== undefined && searched === wanted) {
    const isCommit = listed.text !== searched && (hasAllSettled || isDeadlinePast);
    if (isCommit || listed.text === searched) {
      const next = applySettledSearches(listed, searched, searches, isCommit);
      if (next !== listed) setListed(next);
    }
  }

  const isPending = wanted !== "" && !(searched === wanted && hasAllSettled);
  const isSlow = useHasStayedFor(isPending ? wanted : "", SLOW_SEARCH_MS);

  const sections = useMemo(
    () => (wanted === "" ? [] : buildSections(listed, wanted)),
    [listed, wanted],
  );
  const hasCommitted = wanted !== "" && listed.text === wanted;
  return {
    sections,
    hasCommitted,
    isSlow,
    failed: hasCommitted ? SOURCES.filter((source) => searches[source].isError) : [],
  };
};
