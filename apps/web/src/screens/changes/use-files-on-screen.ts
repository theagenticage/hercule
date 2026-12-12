/**
 * Which files of the Changes surface's list show in its scroller, so the
 * surface draws the diffs of those files and the few past each edge, and
 * reads ahead of them. Every file's header stays drawn, so the keys, a jump
 * and the file list find every file in the page.
 *
 * One IntersectionObserver per list watches every file's element.
 */
import { useEffect, useState, type RefObject } from "react";

/** The first and the last file of a list whose element shows in its scroller, as indexes. */
export interface FilesOnScreen {
  readonly first: number;
  readonly last: number;
}

/** What a list counts as on screen before its observer has reported: its first file. */
const FIRST_FILE: FilesOnScreen = { first: 0, last: 0 };

/**
 * Returns the first and the last of the files `paths` lists whose element,
 * the one that carries the file's path as `data-file-path`, shows in the
 * scroller `scrollerRef` holds. Before the observer has reported, and while
 * no file shows, it returns the first file, so the list starts reading at
 * its top in the commit that draws it. The surface renders again only when
 * a file crosses an edge of the scroller, never per frame of a scroll.
 */
export function useFilesOnScreen(
  scrollerRef: RefObject<HTMLElement | null>,
  paths: readonly string[],
): FilesOnScreen {
  const [onScreen, setOnScreen] = useState(FIRST_FILE);
  // The paths in order, as one value, so the files are watched again only when the list changes.
  const order = paths.join("\n");
  useEffect(() => {
    const scroller = scrollerRef.current!;
    const listed = order === "" ? [] : order.split("\n");
    const showing = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const path = (entry.target as HTMLElement).dataset.filePath!;
          if (entry.isIntersecting) showing.add(path);
          else showing.delete(path);
        }
        const indexes = listed.flatMap((path, index) => (showing.has(path) ? [index] : []));
        const next =
          indexes.length === 0 ? FIRST_FILE : { first: indexes[0]!, last: indexes.at(-1)! };
        setOnScreen((current) =>
          current.first === next.first && current.last === next.last ? current : next,
        );
      },
      { root: scroller },
    );
    for (const section of scroller.querySelectorAll("[data-file-path]")) {
      observer.observe(section);
    }
    return () => {
      observer.disconnect();
    };
  }, [scrollerRef, order]);
  return onScreen;
}
