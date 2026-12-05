import { lazy } from "react";

/**
 * A group row's context menu (`SessionRowMenu`), loaded the first time a row
 * is right-clicked, so the menu's code and styles are not part of the
 * scripts of the first screen (spec 17 section Performance). Render it inside
 * a `Suspense`.
 *
 * This file must never import `./session-row-menu` as a value, or the code
 * would load with the sidebar again.
 */
export const LazySessionRowMenu = lazy(() =>
  import("./session-row-menu").then((module) => ({ default: module.SessionRowMenu })),
);
