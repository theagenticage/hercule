import { lazy, Suspense, useEffect, useMemo, type JSX } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { HerculeClient } from "@hercule/client-core";
import { NewProject } from "../screens/new-project";
import type { PaletteCommand } from "../screens/palette/palette";
import { ProjectPicker } from "../screens/project-picker";
import { isMacPlatform } from "../screens/save-key";
import { hasOpenOverlay } from "../screens/side-pane/has-open-overlay";
import { ORCHESTRATION_NAV, SEPARATOR, SETTINGS_NAV } from "./nav";

// The palette and the ranking it runs are needed only once it opens, so they
// stay out of the first paint.
const Palette = lazy(() =>
  import("../screens/palette/palette").then((module) => ({ default: module.Palette })),
);

/** What the shell shows over the page from the palette: the palette, or the picker and dialog its New thread leads to. */
export type PaletteOverlay = "palette" | "picker" | "new-project" | null;

/**
 * The chord that opens the palette: its label, "⌘K" on a Mac and "Ctrl K"
 * elsewhere, and the same chord as `aria-keyshortcuts` writes it.
 */
export const describePaletteKey = (): { readonly label: string; readonly aria: string } =>
  isMacPlatform(navigator)
    ? { label: "⌘K", aria: "Meta+K" }
    : { label: "Ctrl K", aria: "Control+K" };

/**
 * Checks whether `event` is the palette's chord: ⌘K on a Mac, Ctrl+K
 * elsewhere, with no other modifier. Ctrl+K on a Mac is left alone, because
 * in a text field it deletes to the end of the line.
 */
const isPaletteChord = (event: KeyboardEvent): boolean =>
  event.key.toLowerCase() === "k" &&
  !event.altKey &&
  !event.shiftKey &&
  (isMacPlatform(navigator) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);

/**
 * Hosts the command palette for the shell: its chord, its commands, and the
 * overlays it opens.
 *
 * - The chord opens the palette from anywhere, a text field too, unless
 *   something is open over the page already (a dialog, a menu, a popover):
 *   the palette never opens over another overlay. While the palette is open,
 *   the chord closes it, as Esc does.
 * - The commands are built from the shell's own nav tables, so the palette
 *   goes everywhere the sidebar and the Settings list go, and never anywhere
 *   else. New thread opens the project picker, as the sidebar's button does.
 */
export function CommandPalette({
  client,
  overlay,
  onOverlayChange,
}: {
  readonly client: HerculeClient;
  readonly overlay: PaletteOverlay;
  readonly onOverlayChange: (overlay: PaletteOverlay) => void;
}): JSX.Element | null {
  const navigate = useNavigate();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || !isPaletteChord(event)) return;
      if (overlay === "palette") {
        event.preventDefault();
        onOverlayChange(null);
        return;
      }
      if (overlay !== null || hasOpenOverlay()) return;
      event.preventDefault();
      onOverlayChange("palette");
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [overlay, onOverlayChange]);

  const commands = useMemo((): readonly PaletteCommand[] => {
    const go = (
      key: string,
      title: string,
      to: string,
      extra: Pick<PaletteCommand, "keywords" | "suggested"> = {},
    ): PaletteCommand => ({
      key,
      title,
      ...extra,
      run: () => {
        void navigate({ to });
      },
    });
    return [
      {
        key: "new-thread",
        title: "New thread",
        suggested: true,
        run: () => {
          onOverlayChange("picker");
        },
      },
      go("go-sessions", "Go to Sessions", "/", { keywords: ["threads", "home"] }),
      go("go-all-sessions", "Go to All sessions", "/sessions", { keywords: ["threads"] }),
      ...ORCHESTRATION_NAV.flatMap((item) =>
        item === SEPARATOR
          ? []
          : [
              go(`go${item.to.replaceAll("/", "-")}`, `Go to ${item.label}`, item.to, {
                ...(item.section === true ? { keywords: ["preferences"] } : {}),
                ...(item.to === "/check-in" || item.to === "/tasks" ? { suggested: true } : {}),
              }),
            ],
      ),
      ...SETTINGS_NAV.map((item) =>
        go(`settings${item.to.replaceAll("/", "-")}`, `Settings: ${item.label}`, item.to, {
          keywords: ["preferences"],
        }),
      ),
    ];
  }, [navigate, onOverlayChange]);

  const close = (): void => {
    onOverlayChange(null);
  };

  switch (overlay) {
    case "palette":
      return (
        <Suspense fallback={null}>
          <Palette client={client} commands={commands} onClose={close} />
        </Suspense>
      );
    case "picker":
      return (
        <ProjectPicker
          client={client}
          onClose={close}
          onNewProject={() => {
            onOverlayChange("new-project");
          }}
        />
      );
    case "new-project":
      return <NewProject client={client} onClose={close} />;
    case null:
      return null;
  }
}
