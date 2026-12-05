import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { MAX_SEARCH_TEXT_LENGTH, type Session } from "@hercule/contract";
import { paletteOlderThreadsQuery } from "../../app/queries";

/** How long typing must stop before a search is sent, in milliseconds. */
const TYPING_PAUSE_MS = 180;

/** How long a search may be pending, counted from the last keystroke, before it is called slow. */
const SLOW_SEARCH_MS = 400;

/** One answer of the controller: the words it was asked for and the Threads it found. */
interface OlderAnswer {
  readonly text: string;
  readonly sessions: readonly Session[];
}

/** What `useOlderThreads` returns. */
export interface OlderThreads {
  /**
   * The Threads the controller found for `text` or for any start of it, each
   * once, which the palette ranks and may cut.
   */
  readonly sessions: readonly Session[];
  /** True once the search for the words has been pending longer than 400 ms. */
  readonly isSlow: boolean;
  /** True once the search for the words has failed. */
  readonly hasFailed: boolean;
}

/**
 * Searches the controller for the Threads whose title or role holds `text`,
 * the Done ones from before the sidebar's 14 days included: the palette's
 * "Older threads". Pass an empty string when nothing is to be searched.
 *
 * - Typing waits for a pause of 180 ms before a search is sent, so a burst of
 *   keystrokes sends one request. A newer search aborts the older request.
 *   Clearing `text` drops the search at once.
 * - An answer only adds Threads. The Threads of every answer whose words
 *   `text` still starts with are kept together, so a Thread the palette's
 *   own, looser ranker still matches never vanishes when the answer for the
 *   longer words arrives without it. They leave only when the user edits
 *   `text` so that it no longer starts with those words.
 * - A failed search returns no threads and is logged: the palette's own
 *   results stand without them.
 *
 * Text longer than the controller accepts is not searched.
 */
export const useOlderThreads = (client: HerculeClient, text: string): OlderThreads => {
  const wanted = text.length <= MAX_SEARCH_TEXT_LENGTH ? text : "";
  // The words the search is for: `wanted` once typing has paused.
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
  // Cleared words end the search now, so the next words never ask for the old ones.
  if (wanted === "" && pausedText !== "") setPausedText("");

  const read = useQuery({
    ...paletteOlderThreadsQuery(client, pausedText === "" ? undefined : pausedText),
    // The last answer stands in while the next search runs; `answer` below drops it when it no longer fits.
    placeholderData: keepPreviousData,
  });
  // The answers `wanted` still extends, and the newest one when it does too.
  const [held, setHeld] = useState<readonly OlderAnswer[]>([]);
  const kept = held.filter((each) => wanted.startsWith(each.text));
  const arrived = read.data;
  const answers =
    arrived !== undefined && wanted.startsWith(arrived.text) && !kept.includes(arrived)
      ? [...kept, arrived]
      : kept;
  if (answers.length !== held.length || answers.some((each, index) => each !== held[index])) {
    setHeld(answers);
  }
  const sessions = [
    ...new Map(answers.flatMap((each) => each.sessions).map((each) => [each.id, each])).values(),
  ];

  const hasSettled =
    pausedText === wanted && (read.isError || (read.isSuccess && !read.isPlaceholderData));
  const isPending = wanted !== "" && !hasSettled;

  const [slowText, setSlowText] = useState("");
  useEffect(() => {
    if (!isPending) return;
    const timer = setTimeout(() => {
      setSlowText(wanted);
    }, SLOW_SEARCH_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [isPending, wanted]);
  if (!isPending && slowText !== "") setSlowText("");

  useEffect(() => {
    if (read.error !== null) console.error("Could not search older threads:", read.error);
  }, [read.error]);

  return {
    sessions,
    isSlow: isPending && slowText === wanted,
    hasFailed: wanted !== "" && pausedText === wanted && read.isError,
  };
};
