import { useMemo, useState, type JSX, type ReactNode } from "react";
import { useMatches } from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import type { HerculeClient, Live } from "@hercule/client-core";
import type { SettingsState } from "@hercule/contract";
import { cn, useElementWidth } from "@hercule/ui";
import { SidePaneSlotContext } from "../app/side-pane-slot";
import { CommandPalette, type PaletteOverlay } from "./command-palette";
import { Sidebar } from "./sidebar";
import { TopBar, ownsItsTopBar } from "./top-bar";

/**
 * Renders the frame every in-shell screen sits in: the sidebar, the top bar,
 * the screen, and the side-pane slot to the right, which a screen may fill
 * (see `SidePaneSlot`). The command palette opens over all of it, from its
 * chord or the sidebar's Search (see `CommandPalette`).
 *
 * The frame is exactly one window high, and only `main` scrolls. The sidebar
 * and the top bar therefore never move, and a screen that draws its own header
 * keeps it in view with `sticky`. The router scrolls `main` back to the top on
 * every navigation (see `createAppRouter`).
 */
export function Shell({
  settings,
  client,
  queryClient,
  live,
  children,
}: {
  readonly settings: SettingsState;
  readonly client: HerculeClient;
  readonly queryClient: QueryClient;
  readonly live: Live;
  readonly children: ReactNode;
}): JSX.Element {
  // A screen that draws its own top bar also sets its own padding. The
  // shell's padding would otherwise sit between that header and the window edge.
  const bare = ownsItsTopBar(useMatches());
  // The side-pane slot's element, set by its callback ref once it mounts. It
  // is state rather than a ref, so the screens that fill the slot render
  // again when it appears; a ref would still be null on their first render
  // and would not tell them when it is set.
  const [sidePaneSlot, setSidePaneSlot] = useState<HTMLElement | null>(null);
  // The main column and the slot share the width beside the sidebar. A pane
  // in the slot reads it to leave the main column room.
  const { observeElement: observePanes, width: panesWidth } = useElementWidth();
  // Whether the slot covers the main column, as a maximized side pane does.
  const [covered, setCovered] = useState(false);
  const [paletteOverlay, setPaletteOverlay] = useState<PaletteOverlay>(null);
  const slotState = useMemo(
    () => ({ element: sidePaneSlot, availableWidth: panesWidth, cover: setCovered }),
    [sidePaneSlot, panesWidth],
  );

  return (
    <SidePaneSlotContext value={slotState}>
      <div className="flex h-dvh">
        <Sidebar
          settings={settings}
          client={client}
          queryClient={queryClient}
          live={live}
          onSearch={() => {
            setPaletteOverlay("palette");
          }}
        />
        <div ref={observePanes} className="relative flex min-h-0 min-w-0 flex-1">
          {/* Covered, the main column stays laid out, so it keeps its scroll,
              and is inert, so the keyboard cannot reach what it hides. */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={covered}>
            <TopBar settings={settings} />
            <main
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-y-auto",
                !bare && "px-8 pt-4 pb-28",
              )}
            >
              {children}
            </main>
          </div>
          {/* Empty unless a screen fills it with `SidePaneSlot`. It takes the
              width of what is drawn in it and the window's full height, or,
              covering, the whole width beside the sidebar. */}
          <div
            ref={setSidePaneSlot}
            className={covered ? "absolute inset-0 z-20 flex" : "flex min-h-0 shrink-0"}
          />
        </div>
      </div>
      <CommandPalette
        client={client}
        overlay={paletteOverlay}
        onOverlayChange={setPaletteOverlay}
      />
    </SidePaneSlotContext>
  );
}
