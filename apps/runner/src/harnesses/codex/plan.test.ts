import { describe, expect, it } from "vitest";
import { describePlanType, isUnnamedPlanType } from "./plan";

describe("describePlanType", () => {
  it("names known Codex plans like /status and returns undefined for unknown, unseen, or Object prototype keys", () => {
    const known: ReadonlyArray<readonly [string, string]> = [
      ["free", "Free"],
      ["pro", "Pro 200"],
      ["prolite", "Pro 100"],
      ["promax", "Pro 500"],
      ["team", "Business"],
      ["business", "Enterprise"],
      ["self_serve_business_prolite", "Business Premium"],
      ["enterprise_cbp_automation", "Enterprise (Automation)"],
      ["sci_plus", "Academic Researchers Plus"],
    ];
    for (const [id, label] of known) {
      expect(describePlanType(id), id).toBe(label);
    }

    for (const id of [
      "unknown",
      "future_plan",
      "",
      "toString",
      "__proto__",
      "constructor",
      "hasOwnProperty",
    ]) {
      expect(describePlanType(id), id).toBeUndefined();
    }
  });
});

describe("isUnnamedPlanType", () => {
  it("is true only for an id Codex reports as known that has no name", () => {
    expect(isUnnamedPlanType("future_plan")).toBe(true);
    expect(isUnnamedPlanType("unknown")).toBe(false);
    expect(isUnnamedPlanType("plus")).toBe(false);
  });
});
