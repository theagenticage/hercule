/**
 * Navigation context for internal `hercule://` links in the web app.
 *
 * The shell provides `onOpen` once around its outlet so `Markdown` stays
 * presentational and works in standalone unit tests without a router.
 */
import { createContext, useContext, type JSX, type ReactNode } from "react";
import type { AppLink, AppLinkKind } from "@hercule/client-core";

const WEB_ROUTABLE_KINDS: ReadonlySet<AppLinkKind> = new Set([
  "session",
  "workflow",
  "run",
  "task",
  "assistant",
  "machine",
]);

/** Checks whether the web app has a route to open `kind`. */
export const isWebRoutableAppLink = (kind: AppLinkKind): boolean => WEB_ROUTABLE_KINDS.has(kind);

const AppLinkNavigationContext = createContext<((link: AppLink) => void) | undefined>(undefined);

/** Provides `onOpen` for internal link chips rendered inside `children`. */
export function AppLinkNavigationProvider({
  onOpen,
  children,
}: {
  readonly onOpen: (link: AppLink) => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AppLinkNavigationContext.Provider value={onOpen}>{children}</AppLinkNavigationContext.Provider>
  );
}

/** Returns the handler that opens an internal link in-app, or `undefined` outside the shell. */
export function useOpenAppLink(): ((link: AppLink) => void) | undefined {
  return useContext(AppLinkNavigationContext);
}
