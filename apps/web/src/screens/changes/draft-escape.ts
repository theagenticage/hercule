/**
 * Esc closes an open comment form first, wherever the focus is in the
 * thread (spec 17 §Change views, Keys; spec 14 builds the same): before the
 * floating Thread Card and before leaving the maximized side pane. A form can be open while the focus
 * is on a file's header or the toolbar, outside it, so the form's own
 * handler would not hear the key.
 *
 * While a form is open, one listener on the document, in the capture phase,
 * takes Esc before anything else sees it. A menu or a dialog that is open
 * keeps its own Esc: it closes first, as it does before the maximized pane
 * (`leavesMaximize`). The floating Thread Card is a popover too, but a form
 * comes before it, so it does not count.
 */

/** How each open form cancels, the latest opened last. */
const openForms: (() => void)[] = [];

/**
 * Checks whether a menu or a dialog other than the floating Thread Card is
 * open, which Esc closes first: a popover or dialog of the browser's own, or
 * any `role="dialog"`, which the app's menus and dialogs draw only while
 * open (`hasOpenOverlay` less the card).
 */
const hasOtherLayerOpen = (): boolean =>
  document.querySelector(
    ':popover-open:not([data-thread-card]), dialog[open], [role="dialog"]:not([data-thread-card])',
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
 * Marks a comment form open, which `cancel` closes, until the returned
 * function is called. Esc anywhere in the page then calls the latest open
 * form's `cancel`, before anything else hears it.
 */
export const holdFormOpen = (cancel: () => void): (() => void) => {
  openForms.push(cancel);
  if (openForms.length === 1) document.addEventListener("keydown", takeEscape, true);
  return () => {
    openForms.splice(openForms.indexOf(cancel), 1);
    if (openForms.length === 0) document.removeEventListener("keydown", takeEscape, true);
  };
};
