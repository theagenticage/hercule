/**
 * Focuses a Review Comment's or an outside thread's card that a list asked
 * to show (spec 17 §Change views, Review Comments).
 */

import { revealNote } from "./diff-view";

/**
 * Focuses `card` without scrolling, then brings it into view on the next
 * frame. The list that holds it scrolls to the card's file in the same
 * commit, after the card's own effect, so a card that scrolled itself into
 * view as it took the focus would be scrolled away again. A card under a
 * line its diff has not drawn is not drawn either, and cannot take the
 * focus: its diff first scrolls the line into view (`revealNote`).
 */
export const focusCard = (card: HTMLElement): void => {
  card.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    const shown = (): void => {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
    };
    if (!revealNote(card, shown)) shown();
  });
};
