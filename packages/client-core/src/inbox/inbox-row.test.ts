/** Tests what a row of the Inbox says: its sentence, its time column, who holds it, its place and its hand-off. */
import type { EntityFieldValue, InboxOrder, InboxThing } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { NO_OFFERS, partitionOffers } from "./card-hand-off";
import {
  buildActiveTask,
  buildInboxAsk,
  buildInboxThing,
  buildWorkflowOffer,
} from "./cards.testing";
import { describeInboxRow, type InboxRowContext } from "./inbox-row";

const NOW = new Date("2026-11-12T12:00:00.000Z");
const hoursAgo = (hours: number): string =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const text = (key: string, value: string): EntityFieldValue => ({
  type: "text",
  key,
  label: key,
  text: value,
});

/** Describes a row at `NOW` in a list of `order`, with the user "Rogier" and no workflows to hand to. */
const describe_ = (
  thing: InboxThing,
  context: Partial<InboxRowContext> & { readonly order?: InboxOrder } = {},
) =>
  describeInboxRow(thing, {
    order: "waiting",
    now: NOW,
    offers: NO_OFFERS,
    ...context,
  });

/** A thing Mei has asked a review of, `hours` ago, on a kind with a patience of 24 hours. */
const asked = (hours: number, overrides: Partial<InboxThing> = {}): InboxThing =>
  buildInboxThing("1", {
    asks: [buildInboxAsk("a1", "Mei", { createdAt: hoursAgo(hours) })],
    askCount: 1,
    askKinds: ["acme/review-requested"],
    openKinds: ["acme/review-requested"],
    waitingSince: hoursAgo(hours),
    patience: 24,
    ...overrides,
  });

describe("describeInboxRow", () => {
  it("formats row reasons for asks, quiet things, live workflows, and dismissal comeback asides", () => {
    const multiAsk = asked(2, {
      asks: [
        buildInboxAsk("a2", "Omar", { say: { say: "Omar mentioned you", tone: "plain" } }),
        buildInboxAsk("a1", "Mei"),
      ],
      askCount: 2,
    });
    expect(describe_(multiAsk).reason).toEqual({
      who: "Omar",
      rest: "mentioned you",
      more: 1,
      aside: undefined,
      quiet: false,
    });

    expect(
      describe_(
        asked(2, {
          asks: [buildInboxAsk("a1", null, { say: { say: "Checks are failing", tone: "plain" } })],
        }),
      ).reason,
    ).toMatchObject({ who: undefined, rest: "Checks are failing", more: 0 });

    const quietRich = buildInboxThing("1", {
      status: { label: "In progress", shape: "half", tone: "active" },
      face: {
        context: text("project", "Checkout revamp"),
        fact: { type: "number", key: "events", label: "Events", number: 1234 },
      },
    });
    expect(describe_(quietRich).reason).toEqual({
      rest: "In progress · Checkout revamp · 1.2k events",
      more: 0,
      quiet: true,
    });
    expect(describe_(buildInboxThing("1")).reason).toMatchObject({ rest: "Ticket", quiet: true });

    const reviewed = buildInboxThing("1", {
      task: buildActiveTask("task-1", { workingThreadCount: 1 }),
      liveWorkflows: [{ workflowId: "wf-review", name: "Review PR" }],
    });
    expect(describe_(reviewed).reason).toMatchObject({
      rest: "Review PR running · 1 thread working",
      quiet: true,
    });
    expect(
      describe_(buildInboxThing("1", { task: buildActiveTask("task-1") })).reason,
    ).toMatchObject({
      rest: "Ticket",
      quiet: true,
    });

    const askWithWorkflow = asked(2, {
      task: buildActiveTask("task-1"),
      liveWorkflows: [{ workflowId: "wf-review", name: "Review PR" }],
    });
    expect(describe_(askWithWorkflow).reason).toMatchObject({
      aside: "Review PR running",
      quiet: false,
    });

    expect(describe_(asked(2, { dismissedAt: hoursAgo(26) })).reason.aside).toBe(
      "dismissed 1d ago",
    );
    expect(describe_(asked(2, { dismissedAt: hoursAgo(0.01) })).reason.aside).toBe(
      "dismissed just now",
    );
  });

  it("formats time column across waiting durations, newest order, and task takeover", () => {
    for (const [hours, shown, tone, words] of [
      [0.2, "12m", "fresh", "Waiting 12 minutes"],
      [11, "11h", "fresh", "Waiting 11 hours"],
      [12, "12h", "recent", "Waiting 12 hours"],
      [24, "1d", "due", "Waiting 1 day, due"],
      [72, "3d", "over", "Waiting 3 days, overdue"],
      [24 * 15, "2w", "over", "Waiting 2 weeks, overdue"],
      [24 * 130, "4mo", "over", "Waiting 4 months, overdue"],
    ] as const) {
      expect(describe_(asked(hours)).time, `${String(hours)}h`).toEqual({
        kind: "wait",
        text: shown,
        tone,
        words,
      });
    }

    expect(describe_(asked(0)).time).toMatchObject({ kind: "wait", text: "now" });
    expect(
      describe_(asked(100, { asks: [buildInboxAsk("a2", "Omar", { createdAt: hoursAgo(1) })] }))
        .time,
    ).toMatchObject({ text: "4d" });
    expect(describe_(buildInboxThing("1")).time).toEqual({ kind: "none" });

    const changed = { sourceUpdatedAt: hoursAgo(3) };
    expect(describe_(asked(5, changed), { order: "newest" }).time).toEqual({
      kind: "wait",
      text: "3h",
      tone: "fresh",
      words: "Updated 3h ago",
    });
    expect(describe_(buildInboxThing("1", changed), { order: "newest" }).time).toMatchObject({
      text: "3h",
      words: "Updated 3h ago",
    });
    expect(describe_(asked(30, changed), { order: "newest" }).time).toMatchObject({
      text: "3h",
      tone: "fresh",
    });
    expect(describe_(asked(80, changed), { order: "newest" }).time).toMatchObject({
      text: "3d",
      tone: "over",
    });

    const reviewed = buildInboxThing("1", {
      task: buildActiveTask("task-1"),
      liveWorkflows: [{ workflowId: "wf-review", name: "Review PR" }],
    });
    const quiet = buildInboxThing("1", { task: buildActiveTask("task-1", { title: "Fix it" }) });
    const justHanded = buildInboxThing("1", {
      liveWorkflows: [{ workflowId: "wf-review", name: "Review PR" }],
    });
    for (const order of ["waiting", "newest"] as const) {
      expect(describe_(reviewed, { order }).time).toEqual({
        kind: "task",
        faceSeed: "wf-review",
        words: "Review PR running",
      });
      expect(describe_(quiet, { order }).time).toEqual({
        kind: "task",
        faceSeed: undefined,
        words: "On the Task “Fix it”",
      });
      expect(describe_(justHanded, { order }).time).toEqual({
        kind: "task",
        faceSeed: "wf-review",
        words: "Review PR running",
      });
    }

    const askAndTask = asked(72, {
      task: buildActiveTask("task-1"),
      liveWorkflows: [{ workflowId: "wf-review", name: "Review PR" }],
    });
    expect(describe_(askAndTask).time).toMatchObject({ kind: "wait", text: "3d", tone: "over" });
  });

  it("shows or drops row place based on identifier width and presence of an aside", () => {
    const placed = (place: string, overrides: Partial<InboxThing> = {}): InboxThing =>
      asked(2, { face: { place: text("repository", place) }, identifier: "#6244", ...overrides });

    expect(describe_(placed("storefront-web"))).toMatchObject({
      place: "storefront-web",
      identifier: "#6244",
    });
    expect(describe_(placed("a".repeat(21))).place).toBe("a".repeat(21));
    expect(describe_(placed("a".repeat(22))).place).toBeUndefined();
    expect(
      describe_(
        placed("storefront-web", {
          liveWorkflows: [{ workflowId: "wf", name: "Review PR" }],
          task: buildActiveTask("t"),
        }),
      ).place,
    ).toBeUndefined();
    expect(
      describe_(placed("storefront-web", { dismissedAt: hoursAgo(26) })).place,
    ).toBeUndefined();
  });

  it("computes hand-off summary and task membership", () => {
    const review = buildWorkflowOffer("Review PR", ["acme/review-requested"]);
    const thing = buildInboxThing("1", {
      askKinds: ["acme/review-requested"],
      asks: [buildInboxAsk("a1")],
      askCount: 1,
    });
    const stuck = buildWorkflowOffer("Ship it", [], {
      reason: "repository",
      message: "Other repo",
    });

    expect(describe_(thing).handOff).toBeNull();
    expect(describe_(thing, { offers: partitionOffers([stuck]) }).handOff).toBeNull();
    expect(describe_(thing, { offers: partitionOffers([review]) }).handOff).toEqual({
      kind: "one",
      name: "Review PR",
      faceSeed: review.workflowId,
    });

    const others = ["Zed", "Yan", "Xi"].map((name) => buildWorkflowOffer(name, []));
    expect(describe_(thing, { offers: partitionOffers([...others, review]) }).handOff).toEqual({
      kind: "several",
      faceSeeds: [review.workflowId, "wf-xi", "wf-yan"],
    });

    expect(describe_(thing).isOnTask).toBe(false);
    expect(describe_(buildInboxThing("1", { task: buildActiveTask("task-1") })).isOnTask).toBe(
      true,
    );
  });

  it("composes full screen-reader labels including dropped places and running workflows", () => {
    const full = asked(72, {
      title: "Drop the unused wishlist endpoints",
      status: { label: "Checks failing", shape: "cross", tone: "bad" },
      face: { place: text("repository", "platform-core") },
      identifier: "#6230",
      noun: "Pull request",
      asks: [
        buildInboxAsk("a2", "Omar", { say: { say: "Omar mentioned you", tone: "plain" } }),
        buildInboxAsk("a1", "Mei"),
      ],
      askCount: 2,
    });
    expect(describe_(full).label).toBe(
      "Drop the unused wishlist endpoints. Omar mentioned you, and 1 more ask. waiting 3 days, overdue. Checks failing. Pull request in platform-core. #6230",
    );

    const droppedPlace = asked(2, {
      face: { place: text("repository", "storefront-web-platform-xy") },
      task: buildActiveTask("task-1"),
      liveWorkflows: [{ workflowId: "wf", name: "Review PR" }],
    });
    expect(describe_(droppedPlace).label).toContain("Review PR running");
    expect(describe_(droppedPlace).label).toContain("in storefront-web-platform-xy");
  });
});
