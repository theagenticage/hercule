import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { HarnessLogo } from "../index";

describe("HarnessLogo", () => {
  it("draws known SVG harnesses in currentColor and pi as π", () => {
    for (const harnessId of ["claude-code/claude-code", "codex/codex", "antigravity/antigravity"]) {
      const { container, unmount } = render(<HarnessLogo harnessId={harnessId} />);
      const svg = container.querySelector("svg");
      expect(svg, harnessId).not.toBeNull();
      expect(svg!.getAttribute("fill"), harnessId).toBe("currentColor");
      expect(svg!.getAttribute("aria-hidden"), harnessId).toBe("true");
      unmount();
    }

    const { container } = render(<HarnessLogo harnessId="pi/pi" />);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toBe("π");
  });

  it("draws nothing for unknown or unqualified harness ids", () => {
    for (const harnessId of ["something-else/something-else", "claude-code", "codex", "pi"]) {
      const { container, unmount } = render(<HarnessLogo harnessId={harnessId} />);
      expect(container.querySelector("svg"), harnessId).toBeNull();
      expect(container.textContent, harnessId).toBe("");
      unmount();
    }
  });
});
