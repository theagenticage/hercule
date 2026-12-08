import { describe, expect, it } from "vitest";
import { MAX_ICON_BYTES, MAX_ICON_PATHS } from "@hercule/plugin-host";
import { checkPluginMark } from "./mark";

describe("checkPluginMark", () => {
  it("accepts absent marks, valid SVG paths at the byte/path limits, hues, and normalized CSS colours", () => {
    expect(checkPluginMark(undefined)).toEqual({});

    const valid = { paths: ["M8 0C3.58 0 0 3.58 0 8z", "m1.5-2.25 l-.5,1e-1 Z"] };
    expect(checkPluginMark(valid)).toEqual({ mark: valid });

    const exactBytes = {
      paths: ["M0 0".padEnd(MAX_ICON_BYTES / 2, " "), "L1 1".padEnd(MAX_ICON_BYTES / 2, " ")],
    };
    expect(checkPluginMark(exactBytes)).toEqual({ mark: exactBytes });

    const maxPaths = { paths: Array.from({ length: MAX_ICON_PATHS }, () => "M0 0h1") };
    expect(checkPluginMark(maxPaths)).toEqual({ mark: maxPaths });

    const withHue = { paths: ["M0 0h1"], hue: 210 };
    expect(checkPluginMark(withHue)).toEqual({ mark: withHue });

    expect(checkPluginMark({ paths: ["M0 0h1"], color: "purple" })).toEqual({
      mark: { paths: ["M0 0h1"], color: "#800080" },
    });
    expect(
      checkPluginMark({ paths: ["M0 0h1"], color: { light: "#ABC", dark: "salmon" } }),
    ).toEqual({ mark: { paths: ["M0 0h1"], color: { light: "#aabbcc", dark: "#fa8072" } } });
  });

  it("drops marks with non-SVG path data, empty/excess paths, >4 KB bytes, or invalid CSS colours", () => {
    expect(checkPluginMark({ paths: ['M0 0" onload="alert(1)'] })).toEqual({
      markError:
        "The plugin's mark was left out because one of its paths holds something other than SVG path data.",
    });

    expect(
      checkPluginMark({ paths: Array.from({ length: 10 }, () => "L1 1 ".repeat(100)) }),
    ).toEqual({
      markError: "The plugin's mark was left out because its paths together are larger than 4 KB.",
    });

    expect(
      checkPluginMark({ paths: Array.from({ length: MAX_ICON_PATHS + 1 }, () => "M0 0h1") }),
    ).toEqual({
      markError:
        "The plugin's mark was left out because it has 17 paths, and an icon may have at most 16.",
    });

    expect(checkPluginMark({ paths: [] })).toEqual({
      markError: "The plugin's mark was left out because it has no paths.",
    });

    expect(
      checkPluginMark({ paths: ["M0 0h1"], color: { light: "#fff", dark: "purpel" } }),
    ).toEqual({
      markError:
        'The plugin\'s mark was left out because its colour { light: "#fff", dark: "purpel" } is not a CSS colour. Write a hex code such as "#8250df" or a CSS colour name such as "purple".',
    });
  });
});
