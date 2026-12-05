/**
 * Tests `buildAutoCompactionField`: the choices of the auto-compaction cap,
 * which one is selected, and the note on harnesses that ignore the cap.
 */
import { describe, expect, it } from "vitest";
import type { Harness } from "@hercule/contract";
import { buildAutoCompactionField } from "./auto-compaction";

const harness = (
  displayName: string,
  autoCompactTokenLimit: "native" | "unsupported",
): Pick<Harness, "displayName" | "declared"> => ({
  displayName,
  declared: { autoCompactTokenLimit } as Harness["declared"],
});

describe("buildAutoCompactionField", () => {
  it("offers the harness default, then the presets from small to large", () => {
    const field = buildAutoCompactionField(undefined, []);

    expect(field.choices.map((choice) => [choice.label, choice.limit])).toEqual([
      ["Harness default", null],
      ["100k tokens", 100_000],
      ["200k tokens", 200_000],
      ["300k tokens", 300_000],
      ["500k tokens", 500_000],
      ["1M tokens", 1_000_000],
    ]);
    expect(field.selectedKey).toBe("default");
  });

  it("selects the harness default for a cap that was cleared", () => {
    expect(buildAutoCompactionField(null, []).selectedKey).toBe("default");
  });

  it("selects a stored preset", () => {
    const field = buildAutoCompactionField(500_000, []);

    expect(field.choices.find((choice) => choice.key === field.selectedKey)?.limit).toBe(500_000);
  });

  it("offers a stored cap that is no preset in its place by size", () => {
    const field = buildAutoCompactionField(250_000, []);

    expect(field.choices.map((choice) => choice.limit)).toEqual([
      null,
      100_000,
      200_000,
      250_000,
      300_000,
      500_000,
      1_000_000,
    ]);
    expect(field.choices.find((choice) => choice.key === field.selectedKey)?.label).toBe(
      "250k tokens",
    );
  });

  it("names the harnesses that ignore the cap, and only those", () => {
    expect(buildAutoCompactionField(null, [harness("Claude Code", "native")]).unsupportedNote).toBe(
      null,
    );
    expect(
      buildAutoCompactionField(null, [
        harness("Claude Code", "native"),
        harness("Gizmo", "unsupported"),
      ]).unsupportedNote,
    ).toBe("Gizmo ignores the cap and compacts at its own threshold.");
    expect(
      buildAutoCompactionField(null, [
        harness("Gizmo", "unsupported"),
        harness("Widget", "unsupported"),
      ]).unsupportedNote,
    ).toBe("Gizmo and Widget ignore the cap and compact at their own threshold.");
  });
});
