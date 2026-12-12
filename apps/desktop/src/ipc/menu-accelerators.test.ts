import { describe, expect, it } from "vitest";
import { formatAccelerator } from "./menu-accelerators";

describe("formatAccelerator", () => {
  it.each([
    ["CmdOrCtrl+Shift+I", "⇧⌘I", "Ctrl+Shift+I"],
    ["Alt+CmdOrCtrl+1", "⌥⌘1", "Ctrl+Alt+1"],
    ["CmdOrCtrl+,", "⌘,", "Ctrl+,"],
    ["CmdOrCtrl+Enter", "⌘↵", "Ctrl+Enter"],
    ["CmdOrCtrl+K", "⌘K", "Ctrl+K"],
    ["CmdOrCtrl+Plus", "⌘+", "Ctrl++"],
    ["CmdOrCtrl+-", "⌘−", "Ctrl+-"],
  ])("writes %s as %s on a Mac and %s on Linux", (accelerator, mac, linux) => {
    expect(formatAccelerator(accelerator, "mac")).toBe(mac);
    expect(formatAccelerator(accelerator, "linux")).toBe(linux);
  });

  it("writes the modifiers in the same order whatever order the accelerator names them", () => {
    expect(formatAccelerator("Shift+CmdOrCtrl+Z", "mac")).toBe("⇧⌘Z");
    expect(formatAccelerator("Shift+CmdOrCtrl+Z", "linux")).toBe("Ctrl+Shift+Z");
    expect(formatAccelerator("Shift+Alt+CmdOrCtrl+Z", "mac")).toBe("⌥⇧⌘Z");
    expect(formatAccelerator("Shift+Alt+CmdOrCtrl+Z", "linux")).toBe("Ctrl+Alt+Shift+Z");
  });
});
