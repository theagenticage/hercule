/**
 * Esc closes an open comment form first, wherever the focus is in the
 * thread (spec 17 §Change views, Keys): before the floating Thread Card and
 * before leaving the maximized side pane. A form can be open while the focus
 * is on a file's header or the toolbar, outside it, so the form's own
 * handler would not hear the key.
 *
 * While a form is open, or lines are picked, one listener on the document, in the
 * capture phase,
 * takes Esc before anything else sees it. A menu or a dialog that is open
 * keeps its own Esc: the browser closes those first, as it does for the
 * maximized pane (`leavesMaximize`). The floating Thread Card is a popover
 * too, but a form comes before it, so it does not count. An agent's hover
 * card in the Thread Card takes Esc first the same way while it shows.
 */

/** How each thing that takes Esc first cancels, the latest registered last. */
const openForms: (() => void)[] = [];

/**
 * Checks whether a menu or a dialog other than the floating Thread Card is
 * open, which Esc closes first. An agent's hover card is a popover that takes
 * Esc through here, so it does not count either.
 */
const hasOtherLayerOpen = (): boolean =>
  document.querySelector(
    ":popover-open:not(.thread-card--floating):not(.agent-card), dialog[open]",
  ) !== null;

const takeEscape = (event: KeyboardEvent): void => {
  if (event.key !== "Escape" || event.defaultPrevented || hasOtherLayerOpen()) return;
  const cancel = openForms.at(-1);
  if (cancel === undefined) return;
  // Nothing after this hears the key, and the floating card's close request is cancelled.
  event.preventDefault();
  event.stopPropagation();
  cancel();
};

/**
 * Makes Esc anywhere in the page call `cancel` before anything else hears
 * it, until the returned function is called: for an open comment form, and
 * for lines picked in a diff. The latest caller's `cancel` is the one called.
 */
export const takeEscapeFirst = (cancel: () => void): (() => void) => {
  openForms.push(cancel);
  if (openForms.length === 1) document.addEventListener("keydown", takeEscape, true);
  return () => {
    openForms.splice(openForms.indexOf(cancel), 1);
    if (openForms.length === 0) document.removeEventListener("keydown", takeEscape, true);
  };
};
