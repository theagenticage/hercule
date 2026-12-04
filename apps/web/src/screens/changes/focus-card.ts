/**
 * Focuses a Review Comment's card that a list asked to show (spec 14 §Change
 * views on the thread surface).
 */

/**
 * Focuses `card` without scrolling, then brings it into view on the next
 * frame. The list that holds it scrolls to the card's file in the same
 * commit, after the card's own effect, so a card that scrolled itself into
 * view as it took the focus would be scrolled away again.
 */
export const focusCard = (card: HTMLElement): void => {
  card.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    card.scrollIntoView({ block: "nearest" });
  });
};
