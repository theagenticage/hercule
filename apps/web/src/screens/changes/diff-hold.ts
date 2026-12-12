/**
 * Lets an open comment form keep the diff it is in drawn. The Changes
 * surface draws only the diffs in and near its view, and a form's text lives
 * in the form, so a form scrolled far away would lose it if its diff were
 * taken out of the page.
 */
import { createContext } from "react";

/**
 * Keeps the diff around the caller drawn until the returned function is
 * called. Undefined where every diff stays drawn, such as an Entity tab's
 * review.
 */
export const DiffHoldContext = createContext<(() => () => void) | undefined>(undefined);
