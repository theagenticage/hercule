/**
 * What the side pane shows in place of code that failed to load: the pane's
 * own code, or the code of the surface a tab shows. It lives outside the
 * pane's lazily loaded module, so the thread's split can show it when that
 * module is the one that failed.
 */
import type { JSX } from "react";
import { useRouteContext, useRouterState } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { reloadOnScreen } from "../../app/last-screen";
import "./surface-load-failure.css";

/** The words of the failure for each part that can fail: a tab's surface or the whole pane. */
const FAILED_PART_WORDS = {
  tab: { title: "This tab did not load", closeLabel: "Close tab" },
  pane: { title: "The side pane did not load", closeLabel: "Close side pane" },
} as const;

/**
 * Renders the failure of the load of `part`'s code: that it did not load,
 * that the thread beside it still works, what a reload costs, two ways out,
 * and then the error's own message, so the user can report it:
 *
 * - Close tab, or Close side pane, the suggested answer, runs `onClose`,
 *   which closes it, so the thread beside it gets its room back and nothing
 *   is lost.
 * - Reload Hercule reloads the window on the open screen (`reloadOnScreen`).
 *   It is the only way to load the code again, because Chromium keeps a
 *   dynamic import that failed until the page reloads. It also clears every
 *   message the user has typed and not sent, which the window holds only in
 *   memory, so the lead says so before the buttons.
 */
export function SurfaceLoadFailure({
  part,
  error,
  onClose,
}: {
  readonly part: keyof typeof FAILED_PART_WORDS;
  readonly error: unknown;
  readonly onClose: () => void;
}): JSX.Element {
  const { title, closeLabel } = FAILED_PART_WORDS[part];
  const { controller } = useRouteContext({ from: "/_connected" });
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <div className="surface-load-failure">
      <div className="surface-load-failure-text" role="alert">
        <h2 className="surface-load-failure-title">{title}</h2>
        <p className="surface-load-failure-lead">
          Its code failed to load, and only a reload loads it again. You can keep working in the
          thread. Reloading Hercule clears unsent messages in this window.
        </p>
      </div>
      <div className="surface-load-failure-actions">
        <button type="button" className="btn btn--accent" onClick={onClose}>
          {closeLabel}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            reloadOnScreen(controller.url, pathname);
          }}
        >
          Reload Hercule
        </button>
      </div>
      <p className="surface-load-failure-error">{readErrorMessage(error)}</p>
    </div>
  );
}
