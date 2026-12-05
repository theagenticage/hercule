import { describe, expect, it } from "vitest";
import { buildRowSecondLine } from "./group-row";

const PLACE = { clip: "studio-mac", keep: "" };
const ACTIVITY_AT = "2026-11-19T09:00:00.000Z";

describe("buildRowSecondLine", () => {
  it("starts a working row's line with its state, then where it works, and leaves the age out", () => {
    expect(
      buildRowSecondLine({
        status: "working",
        activityAt: ACTIVITY_AT,
        ask: null,
        placeLabel: PLACE,
      }),
    ).toEqual([
      { kind: "state", state: "working", word: "Working" },
      { kind: "place", label: PLACE },
    ]);
  });

  it("starts a waiting row's line with its state, then the question in place of where it works", () => {
    const ask = { askerLabel: null, question: "Keep the old Grafana folder?" };
    expect(
      buildRowSecondLine({ status: "question", activityAt: ACTIVITY_AT, ask, placeLabel: PLACE }),
    ).toEqual([
      { kind: "state", state: "question", word: "Question" },
      { kind: "ask", ask },
    ]);
    expect(
      buildRowSecondLine({
        status: "approval",
        activityAt: ACTIVITY_AT,
        ask,
        placeLabel: PLACE,
      })[0],
    ).toEqual({ kind: "state", state: "approval", word: "Approval" });
  });

  it("names a queued or offline row's state in words", () => {
    for (const [state, word] of [
      ["queued", "Queued"],
      ["offline", "Offline"],
    ] as const) {
      expect(
        buildRowSecondLine({
          status: state,
          activityAt: ACTIVITY_AT,
          ask: null,
          placeLabel: PLACE,
        }),
      ).toEqual([
        { kind: "state", state, word },
        { kind: "place", label: PLACE },
      ]);
    }
  });

  it("ends a row with no state with its age, after where it works", () => {
    expect(
      buildRowSecondLine({ status: "age", activityAt: ACTIVITY_AT, ask: null, placeLabel: PLACE }),
    ).toEqual([
      { kind: "place", label: PLACE },
      { kind: "age", at: ACTIVITY_AT },
    ]);
  });

  it("shortens the line to the state and the project when the project's name is given, leaving the detail out", () => {
    const ask = { askerLabel: null, question: "Keep the old Grafana folder?" };

    expect(
      buildRowSecondLine(
        { status: "working", activityAt: ACTIVITY_AT, ask: null, placeLabel: PLACE },
        "webshop",
      ),
    ).toEqual([
      { kind: "state", state: "working", word: "Working" },
      { kind: "project", name: "webshop" },
    ]);
    expect(
      buildRowSecondLine(
        { status: "approval", activityAt: ACTIVITY_AT, ask, placeLabel: PLACE },
        "payments-api",
      ),
    ).toEqual([
      { kind: "state", state: "approval", word: "Approval" },
      { kind: "project", name: "payments-api" },
    ]);
  });

  it("puts the project last, after the age, on a row with no state when the project's name is given", () => {
    expect(
      buildRowSecondLine(
        { status: "age", activityAt: ACTIVITY_AT, ask: null, placeLabel: PLACE },
        "No project",
      ),
    ).toEqual([
      { kind: "age", at: ACTIVITY_AT },
      { kind: "project", name: "No project" },
    ]);
  });

  it("reads a snoozed row's wake time, then its project, or its place without a project", () => {
    const row = { status: "age", activityAt: ACTIVITY_AT, ask: null, placeLabel: PLACE } as const;
    const until = "2026-11-19T18:00:00.000Z";

    expect(buildRowSecondLine(row, "webshop", { until, at: ACTIVITY_AT })).toEqual([
      { kind: "wake", until },
      { kind: "project", name: "webshop" },
    ]);
    expect(buildRowSecondLine(row, undefined, { until: null, at: ACTIVITY_AT })).toEqual([
      { kind: "wake", until: null },
      { kind: "place", label: PLACE },
    ]);
  });
});
