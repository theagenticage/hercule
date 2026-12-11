/**
 * Tests that a frame's theme carries the app's own value for each variable it
 * reads, its fonts among them, and the crew wheel of the mode as its data series.
 */
import { describe, expect, it } from "vitest";
import { buildFrameTheme } from "./frame-theme";

const seriesOf = (vars: Readonly<Record<string, string>>): string[] =>
  Object.keys(vars)
    .filter((name) => name.startsWith("--series-"))
    .map((name) => `${name}: ${vars[name]}`);

describe("buildFrameTheme", () => {
  it("posts the app's value for each variable it reads", () => {
    const { vars } = buildFrameTheme((name) => `app value of ${name}`, "dark");
    expect(vars["--ink"]).toBe("app value of --ink");
    expect(vars["--accent-fg"]).toBe("app value of --accent-fg");
    expect(vars["--font-ui"]).toBe("app value of --font-ui");
    expect(vars["--font-mono"]).toBe("app value of --font-mono");
    for (const [name, value] of Object.entries(vars)) {
      if (name.startsWith("--") && !name.startsWith("--series-"))
        expect(value).toBe(`app value of ${name}`);
    }
  });

  it("sets the frame's colour scheme to the mode, so a dark frame has no light backdrop", () => {
    expect(buildFrameTheme(() => "", "dark").vars["color-scheme"]).toBe("dark");
    expect(buildFrameTheme(() => "", "light").vars["color-scheme"]).toBe("light");
  });

  it("posts the crew wheel of the mode as eight series, in order", () => {
    expect(seriesOf(buildFrameTheme(() => "", "dark").vars)).toEqual([
      "--series-1: #3ca2e0",
      "--series-2: #a85514",
      "--series-3: #2ab186",
      "--series-4: #8856a5",
      "--series-5: #7aa950",
      "--series-6: #a24c80",
      "--series-7: #00b0b5",
      "--series-8: #6462b7",
    ]);
    expect(seriesOf(buildFrameTheme(() => "", "light").vars)).toEqual([
      "--series-1: #259cde",
      "--series-2: #984000",
      "--series-3: #00ac7e",
      "--series-4: #784196",
      "--series-5: #71a342",
      "--series-6: #91366f",
      "--series-7: #00abb1",
      "--series-8: #544fa9",
    ]);
  });
});
