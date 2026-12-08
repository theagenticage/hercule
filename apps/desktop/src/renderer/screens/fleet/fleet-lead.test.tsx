/**
 * Tests how the Fleet page's lead is laid out. The words themselves are
 * decided by `describeFleetPage` in `@hercule/client-core/fleet`.
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { FleetPageLead } from "./fleet-lead";

describe("FleetPageLead", () => {
  it("draws no line of totals under a headline that has none", () => {
    const { container } = render(
      <FleetPageLead
        lead={{ headline: [{ text: "No machine has joined yet.", kind: "plain" }], detail: [] }}
      />,
    );

    expect(container.querySelector("p")).toBeNull();
  });
});
