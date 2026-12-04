/** Tests the save chord's words: ⌘ on a Mac, Ctrl on any other platform. */
import { describe, expect, it } from "vitest";
import { describeSaveKey } from "./save-key";

describe("describeSaveKey", () => {
  it("says ⌘ on a Mac, from the client hints or from navigator.platform", () => {
    expect(describeSaveKey({ platform: "MacIntel" })).toBe("⌘ ↵");
    expect(describeSaveKey({ platform: "", userAgentData: { platform: "macOS" } })).toBe("⌘ ↵");
  });

  it("says Ctrl on Linux and Windows, and trusts the client hints over navigator.platform", () => {
    expect(describeSaveKey({ platform: "Linux x86_64" })).toBe("Ctrl ↵");
    expect(describeSaveKey({ platform: "Win32", userAgentData: { platform: "Windows" } })).toBe(
      "Ctrl ↵",
    );
    expect(describeSaveKey({ platform: "MacIntel", userAgentData: { platform: "Linux" } })).toBe(
      "Ctrl ↵",
    );
  });
});
