/**
 * "Open a surface": what the side pane shows while it holds no tab, in its
 * middle (spec 14 §Change views on the thread surface). It lists the
 * surfaces the "+" menu lists (`listSidePaneSurfaces`), with the same keys.
 */
import { useEffect, useId, type JSX } from "react";
import { nameSidePaneTab, type SidePaneTab } from "@hercule/client-core";
import { keySidePaneTab, type SidePaneSurface } from "@hercule/client-core/side-pane-surfaces";
import { isTextField } from "../text-field";
import { hasOpenOverlay } from "./has-open-overlay";

/**
 * Returns the tab of `surfaces` whose key `event` presses, or undefined when
 * it presses none: a bare key, not held with ⌘, ⌃ or ⌥, which keep the
 * meaning the browser gives them, not a key held down that repeats, and not
 * typed into a text field. The field is judged by `composedPath()[0]`, so a
 * field in a shadow root counts.
 */
export const findSurfaceForKey = (
  event: KeyboardEvent,
  surfaces: readonly SidePaneSurface[],
): SidePaneTab | undefined => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return undefined;
  if (isTextField(event.composedPath()[0] ?? null)) return undefined;
  return surfaces.find((each) => each.key === event.key.toUpperCase())?.tab;
};

/** Renders the title of an Entity entry's entity, quieter than its identifier, or nothing. */
export function SurfaceTitle({
  tab,
  titles,
}: {
  readonly tab: SidePaneTab;
  readonly titles: ReadonlyMap<string, string>;
}): JSX.Element | null {
  const title = tab.kind === "entity" ? titles.get(tab.entityId) : undefined;
  return title === undefined ? null : <span className="text-muted"> {title}</span>;
}

/**
 * Renders "Open a surface": a plain centred list of `surfaces`, each its name
 * and its key, at most 320px wide. A Changes entry is named by its checkout
 * in `checkoutNames` when the work spans several, and an Entity entry by its
 * identifier in `entityNames`, followed by its title in `entityTitles`. A press of a row, or of its key anywhere on
 * the page while the list shows and nothing is open over the page
 * (`hasOpenOverlay`), calls `onPick` with the row's tab.
 */
export function SurfaceChooser({
  surfaces,
  checkoutNames,
  entityNames,
  entityTitles,
  onPick,
}: {
  readonly surfaces: readonly SidePaneSurface[];
  readonly checkoutNames: ReadonlyMap<string, string>;
  readonly entityNames: ReadonlyMap<string, string>;
  readonly entityTitles: ReadonlyMap<string, string>;
  readonly onPick: (tab: SidePaneTab) => void;
}): JSX.Element {
  const headingId = useId();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || hasOpenOverlay()) return;
      const tab = findSurfaceForKey(event, surfaces);
      if (tab === undefined) return;
      event.preventDefault();
      onPick(tab);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onPick, surfaces]);
  return (
    <section
      aria-labelledby={headingId}
      className="m-auto flex w-full max-w-[320px] flex-col gap-0.5 px-4 pb-16"
    >
      <h3
        id={headingId}
        className="px-2 pb-1.5 text-label font-emph tracking-[0.1em] text-faint uppercase"
      >
        Open a surface
      </h3>
      {surfaces.map((each) => (
        <button
          key={keySidePaneTab(each.tab)}
          type="button"
          aria-keyshortcuts={each.key}
          onClick={() => {
            onPick(each.tab);
          }}
          className="flex cursor-pointer items-center rounded-control px-2 py-1.5 text-left text-row text-ink hover:bg-line-soft focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
        >
          <span className="min-w-0 flex-1 truncate">
            {nameSidePaneTab(each.tab, checkoutNames, entityNames)}
            <SurfaceTitle tab={each.tab} titles={entityTitles} />
          </span>
          {each.key === undefined ? null : (
            <kbd className="font-mono text-fine text-faint">{each.key}</kbd>
          )}
        </button>
      ))}
    </section>
  );
}
