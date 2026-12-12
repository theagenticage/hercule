/**
 * Lets what the user is doing in a diff keep it drawn. The Changes surface
 * draws only the diffs in and near its view, and an open comment form keeps
 * its text, as a diff keeps its picked lines, in the page, so either would be
 * lost if its diff were taken out of the page while the list scrolls.
 */
import { createContext } from "react";

/**
 * Keeps the diff around the caller drawn until the returned function is
 * called. Undefined where every diff stays drawn, such as an Entity tab's
 * review.
 */
export const DiffHoldContext = createContext<(() => () => void) | undefined>(undefined);

/**
 * Takes the surface's one pick for the caller: `drop` is called when a pick
 * is made in another diff, which then holds it. Returns the function that
 * gives the pick back. One pick at a time keeps the diffs held drawn for
 * picked lines to one, however many files the user picked lines in.
 * Undefined where every diff stays drawn.
 */
export const DiffPickContext = createContext<((drop: () => void) => () => void) | undefined>(
  undefined,
);
