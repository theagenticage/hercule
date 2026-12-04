/**
 * Checks whether something is open over the page that takes the keyboard
 * first: a popover or a dialog of the browser's own, such as the floating
 * Thread Card, or a dialog of the `@hercule/ui` primitives and the screens,
 * which draw one only while it is open. The side pane's keys wait for it:
 * Esc closes it before it leaves a maximized pane, and the chooser's keys do
 * nothing while it shows.
 */
export const hasOpenOverlay = (): boolean =>
  document.querySelector(':popover-open, dialog[open], [role="dialog"]') !== null;
