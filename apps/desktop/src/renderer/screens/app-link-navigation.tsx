/**
 * Renderer-local navigation context for internal `hercule://` links.
 *
 * The shell provides `onOpen` once around its outlet so any `Markdown` or
 * `MessageField` inside the app can navigate on click without importing route-
 * private modules or requiring router context in standalone specimens and tests.
 */
import { createContext, useContext, type JSX, type ReactNode } from "react";
import type { AppLink, AppLinkKind } from "@hercule/client-core";

const DESKTOP_ROUTABLE_KINDS: ReadonlySet<AppLinkKind> = new Set([
  "session",
  "workflow",
  "run",
  "task",
  "assistant",
  "discussion",
  "wiki",
  "machine",
  "inbox",
]);

/** Checks whether the desktop app has a route to open `kind`. */
export const isDesktopRoutableAppLink = (kind: AppLinkKind): boolean =>
  DESKTOP_ROUTABLE_KINDS.has(kind);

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
