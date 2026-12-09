/**
 * Tests that `HarnessLogo` draws a mark for each shipped harness, by its
 * qualified id, and nothing for an id it does not know. A mark keyed by a
 * stale id would silently draw nothing, so each id is checked here.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { HarnessLogo } from "./harness-logo";

afterEach(cleanup);

describe("HarnessLogo", () => {
  it("draws an accessible-hidden SVG mark for each shipped SVG harness and π for pi/pi", () => {
    for (const harnessId of ["claude-code/claude-code", "codex/codex", "antigravity/antigravity"]) {
      const { container } = render(<HarnessLogo harnessId={harnessId} size={13} />);
      const svg = container.querySelector("svg");
      expect(svg, harnessId).not.toBeNull();
      expect(svg!.getAttribute("fill")).toBe("currentColor");
      expect(svg!.getAttribute("aria-hidden")).toBe("true");
      cleanup();
    }

    const { container } = render(<HarnessLogo harnessId="pi/pi" size={13} />);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toBe("π");
  });

  it("draws nothing for unknown or unqualified harness ids", () => {
    for (const harnessId of ["something-else/something-else", "claude-code", "codex", "pi"]) {
      const { container } = render(<HarnessLogo harnessId={harnessId} size={13} />);
      expect(container.innerHTML, harnessId).toBe("");
      cleanup();
    }
  });
});
