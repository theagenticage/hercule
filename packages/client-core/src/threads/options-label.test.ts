/**
 * Tests `buildOptionsLabel(descriptors, selected)`, the short label the model
 * options selector shows for the picked options, and `describeOptionsLabel`,
 * which names the option that label belongs to.
 */
import { describe, expect, it } from "vitest";
import type { ModelOption } from "@hercule/contract";
import { buildOptionsLabel, describeOptionsLabel } from "./options-label";

const EFFORT: ModelOption = {
  id: "effort",
  label: "Reasoning effort",
  kind: "select",
  choices: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
  ],
  default: "medium",
};

const THINKING: ModelOption = {
  id: "thinking",
  label: "Extended thinking",
  kind: "boolean",
  default: false,
};

const THINKING_LEVELS: ModelOption = {
  id: "thinking",
  label: "Thinking",
  kind: "select",
  choices: [
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
    { value: "max", label: "Max" },
  ],
  default: "low",
};

const THINKING_LEVELS_WITH_OFF: ModelOption = {
  ...THINKING_LEVELS,
  choices: [{ value: "off", label: "Off" }, ...(THINKING_LEVELS.choices ?? [])],
  default: "off",
};

const FAST_MODE: ModelOption = {
  id: "fastMode",
  label: "Fast mode",
  kind: "boolean",
  default: false,
};

describe("options-label", () => {
  it("builds short labels for effort, boolean/leveled thinking, off states, and fast mode bolt", () => {
    expect(buildOptionsLabel([], {})).toBeNull();
    expect(buildOptionsLabel([EFFORT], { effort: "high" })).toBe("High");
    expect(buildOptionsLabel([THINKING], { thinking: true })).toBe("Thinking on");
    expect(buildOptionsLabel([THINKING], { thinking: false })).toBeNull();
    expect(buildOptionsLabel([THINKING_LEVELS], { thinking: "max" })).toBe("Max");
    expect(buildOptionsLabel([THINKING_LEVELS], {})).toBe("Low");
    expect(buildOptionsLabel([THINKING_LEVELS_WITH_OFF], {})).toBeNull();
    expect(buildOptionsLabel([THINKING_LEVELS_WITH_OFF], { thinking: "off" })).toBeNull();
    expect(buildOptionsLabel([THINKING_LEVELS_WITH_OFF], { thinking: "high" })).toBe("High");
    expect(buildOptionsLabel([FAST_MODE], { fastMode: true })).toBeNull();
    expect(buildOptionsLabel([EFFORT, FAST_MODE], { effort: "high", fastMode: true })).toBe(
      "High ⚡",
    );
    expect(buildOptionsLabel([THINKING, FAST_MODE], { thinking: true, fastMode: true })).toBe(
      "Thinking on ⚡",
    );
    expect(buildOptionsLabel([EFFORT, FAST_MODE], { effort: "high", fastMode: false })).toBe(
      "High",
    );
  });

  it("describes the option name and value or returns null when no reasoning option is shown", () => {
    expect(describeOptionsLabel([EFFORT, FAST_MODE], { effort: "high", fastMode: true })).toEqual({
      name: "Effort",
      value: "High ⚡",
    });
    expect(describeOptionsLabel([THINKING_LEVELS], { thinking: "max" })).toEqual({
      name: "Thinking",
      value: "Max",
    });
    expect(describeOptionsLabel([THINKING], { thinking: true })).toEqual({
      name: null,
      value: "Thinking on",
    });
    expect(describeOptionsLabel([FAST_MODE], { fastMode: true })).toBeNull();
  });
});
