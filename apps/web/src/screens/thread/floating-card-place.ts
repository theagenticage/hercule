/**
 * Where the floating Thread Card goes, in the window, from where the
 * header's toggle that opens it is (spec 14 §Change views on the thread
 * surface).
 */

/** The card's width where the window has room for it, in px. */
export const CARD_WIDTH = 264;

/** What the card keeps free between itself and the window's edges, in px. */
const MARGIN = 8;

/** How far from the toggle the card hangs, in px. */
const GAP = 8;

/** What the card keeps free under it when it hangs below the toggle, in px. */
const BOTTOM_ROOM = 18;

/** The least height worth hanging the card below the toggle, before it goes above instead. */
const MIN_HEIGHT = 160;

/** Where the floating card goes: its fixed offsets and size, in px. */
export interface FloatingCardPlace {
  /** From the window's top when the card hangs below the toggle, else undefined. */
  readonly top: number | undefined;
  /** From the window's bottom when the card stands above the toggle, else undefined. */
  readonly bottom: number | undefined;
  readonly right: number;
  readonly width: number;
  readonly maxHeight: number;
}

/** Returns `value` no lower than `lowest` and no higher than `highest`. */
const clamp = (value: number, lowest: number, highest: number): number =>
  Math.min(Math.max(value, lowest), highest);

/**
 * Returns where the card goes for a toggle at `toggle` in a window of
 * `viewport`: its right edge on the toggle's, and below it, unless there is
 * more room above when less than `MIN_HEIGHT` is left below. It is never
 * wider than the window less `MARGIN` on each side, never closer than
 * `MARGIN` to an edge, and its height is never negative, even for a toggle
 * scrolled or laid out off the window.
 */
export const placeFloatingCard = (
  toggle: Pick<DOMRect, "top" | "bottom" | "right">,
  viewport: { readonly width: number; readonly height: number },
): FloatingCardPlace => {
  const width = Math.max(0, Math.min(CARD_WIDTH, viewport.width - 2 * MARGIN));
  const right = clamp(viewport.width - toggle.right, MARGIN, viewport.width - MARGIN - width);
  const top = clamp(toggle.bottom + GAP, MARGIN, viewport.height);
  const belowHeight = viewport.height - BOTTOM_ROOM - top;
  const bottom = clamp(viewport.height - toggle.top + GAP, MARGIN, viewport.height);
  const aboveHeight = viewport.height - MARGIN - bottom;
  return belowHeight >= MIN_HEIGHT || belowHeight >= aboveHeight
    ? { top, bottom: undefined, right, width, maxHeight: Math.max(0, belowHeight) }
    : { top: undefined, bottom, right, width, maxHeight: Math.max(0, aboveHeight) };
};
