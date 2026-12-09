import { describe, expect, it } from "vitest";
import { decideMachineTransitionTypes } from "./machine-transition";

const move = (from: string | undefined, to: string, isMotionReduced = false) =>
  decideMachineTransitionTypes(
    {
      ...(from === undefined ? {} : { fromLocation: { pathname: from } }),
      toLocation: { pathname: to },
    },
    isMotionReduced,
  );

describe("decideMachineTransitionTypes", () => {
  it("runs fleet-machine transition only between /fleet and /fleet/:id, and never under reduced motion", () => {
    expect(move("/fleet", "/fleet/runner-1")).toEqual(["fleet-machine"]);
    expect(move("/fleet/runner-1", "/fleet")).toEqual(["fleet-machine"]);
    expect(move("/fleet/", "/fleet/runner-1/")).toEqual(["fleet-machine"]);

    expect(move("/fleet", "/fleet/runner-1", true)).toBe(false);
    expect(move(undefined, "/fleet")).toBe(false);
    expect(move("/workflows", "/fleet")).toBe(false);
    expect(move("/fleet/runner-1", "/workflows")).toBe(false);
    expect(move("/fleet/runner-1", "/fleet/runner-2")).toBe(false);
    expect(move("/fleet/runner-1", "/fleet/runner-1/activity")).toBe(false);
    expect(move("/fleetwood", "/fleet/runner-1")).toBe(false);
  });
});
