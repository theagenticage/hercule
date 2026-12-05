/**
 * "Open a surface": what the side pane shows while it holds no tab, in its
 * middle (spec 17 §Change views). It lists the surfaces the "+" menu lists,
 * with the same keys.
 */
import { useEffect, useId, type JSX } from "react";
import { nameSidePaneTab, type SidePaneTab } from "@hercule/client-core";
import type { EntityStatus } from "@hercule/contract";
import { keySidePaneTab, type SidePaneSurface } from "@hercule/client-core/side-pane-surfaces";
import { isTextField } from "../../app/text-field";
import { renderTabIcon } from "./surface-icons";

/**
 * Returns the tab of `surfaces` whose key `event` presses, or undefined when
 * it presses none: a bare key, not held with ⌘, ⌃ or ⌥, which keep the
 * meaning the system and the menu give them, and not typed into a text
 * field. The field is judged by `composedPath()[0]`, so a field in a shadow
 * root counts.
 */
export const findSurfaceForKey = (
  event: KeyboardEvent,
  surfaces: readonly SidePaneSurface[],
): SidePaneTab | undefined => {
  if (event.metaKey || event.ctrlKey || event.altKey) return undefined;
  if (isTextField(event.composedPath()[0] ?? null)) return undefined;
  return surfaces.find((each) => each.key === event.key.toUpperCase())?.tab;
};

/**
 * Renders "Open a surface": a plain centered list of `surfaces`, each its
 * icon, its name and its key, at most 320px wide. A press of a row, or of its
 * key anywhere in the window while the list shows, calls `onPick` with the
 * row's tab. `checkoutNames` names a Changes row's checkout when the work
 * spans several (`nameChangesCheckouts`), `entityNames` names an entity's
 * row (`nameEntityTabs`), and `entityStatuses` gives its icon.
 */
export function SurfaceChooser({
  surfaces,
  checkoutNames,
  entityNames,
  entityStatuses,
  onPick,
}: {
  readonly surfaces: readonly SidePaneSurface[];
  readonly checkoutNames: ReadonlyMap<string, string>;
  readonly entityNames: ReadonlyMap<string, string>;
  readonly entityStatuses: ReadonlyMap<string, EntityStatus>;
  readonly onPick: (tab: SidePaneTab) => void;
}): JSX.Element {
  const headingId = useId();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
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
    <section aria-labelledby={headingId} className="side-pane-chooser">
      <h3 id={headingId}>Open a surface</h3>
      {surfaces.map((each) => (
        <button
          key={keySidePaneTab(each.tab)}
          type="button"
          aria-keyshortcuts={each.key}
          onClick={() => {
            onPick(each.tab);
          }}
        >
          {renderTabIcon(each.tab, entityStatuses)}
          <span>{nameSidePaneTab(each.tab, checkoutNames, entityNames)}</span>
          {each.key === undefined ? null : <kbd>{each.key}</kbd>}
        </button>
      ))}
    </section>
  );
}
