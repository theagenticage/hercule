import { describe, expect, it } from "vitest";
import { looksLikeKde } from "./password-store";

describe("looksLikeKde", () => {
  it("returns true for KDE Plasma desktop env variants", () => {
    const kdeEnvs: ReadonlyArray<Record<string, string>> = [
      { XDG_CURRENT_DESKTOP: "KDE", KDE_SESSION_VERSION: "6" },
      { XDG_CURRENT_DESKTOP: "KDE", DESKTOP_SESSION: "plasma" },
      { XDG_CURRENT_DESKTOP: "Hyprland:KDE" },
      { XDG_CURRENT_DESKTOP: "Hyprland: KDE " },
      { DESKTOP_SESSION: "kde4" },
      { DESKTOP_SESSION: "kde-plasma" },
      { KDE_FULL_SESSION: "true" },
      { XDG_CURRENT_DESKTOP: "NotKDE" },
    ];
    for (const env of kdeEnvs) {
      expect(looksLikeKde(env), JSON.stringify(env)).toBe(true);
    }
  });

  it("returns false for non-KDE desktops and bare Wayland sessions", () => {
    const nonKdeEnvs: ReadonlyArray<Record<string, string>> = [
      { XDG_CURRENT_DESKTOP: "Hyprland" },
      { XDG_CURRENT_DESKTOP: "sway" },
      { WAYLAND_DISPLAY: "wayland-1" },
      { XDG_CURRENT_DESKTOP: "LXQt" },
      { XDG_CURRENT_DESKTOP: "GNOME" },
      { XDG_CURRENT_DESKTOP: "X-Cinnamon" },
      { XDG_CURRENT_DESKTOP: "XFCE", DESKTOP_SESSION: "xfce" },
    ];
    for (const env of nonKdeEnvs) {
      expect(looksLikeKde(env), JSON.stringify(env)).toBe(false);
    }
  });
});
