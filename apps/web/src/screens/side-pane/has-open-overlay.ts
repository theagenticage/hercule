/**
 * What is open over the page and takes the keyboard first: a popover or a
 * dialog of the browser's own, such as the floating Thread Card; a dialog or
 * a menu of the `@hercule/ui` primitives and the screens, which draw one
 * only while it is open; and the wrapper Radix puts around any content it
 * places beside its trigger, in a portal, such as a select's list or the
 * Changes surface's scope menu.
 */
const OVERLAYS = [
  ":popover-open",
  "dialog[open]",
  '[role="dialog"]',
  '[role="menu"]',
  "[data-radix-popper-content-wrapper]",
];

/**
 * Checks whether something is open over the page (`OVERLAYS`), leaving out
 * what `ignored` matches, a selector such as `[data-thread-card]`. The side
 * pane's keys wait for it: Esc closes it before it leaves a maximized pane,
 * the chooser's keys and the Changes surface's single-letter keys do nothing
 * while it shows, and a comment form's Esc leaves it its own.
 */
export const hasOpenOverlay = (ignored?: string): boolean =>
  document.querySelector(
    OVERLAYS.map((overlay) =>
      ignored === undefined ? overlay : `${overlay}:not(${ignored})`,
    ).join(", "),
  ) !== null;
