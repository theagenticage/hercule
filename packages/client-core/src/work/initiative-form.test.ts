/**
 * Tests what the Initiative sheet works out: the hue a new Initiative shows,
 * the date it stores, and the payloads it sends.
 */
import { describe, expect, it } from "vitest";
import { INITIATIVE_HUES, type Initiative, type InitiativeHue } from "@hercule/contract";
import {
  buildInitiativeCreateInput,
  buildInitiativeDraft,
  buildInitiativeUpdateInput,
  buildNewInitiativeDraft,
  chooseNewInitiativeHue,
  convertDayToTimestamp,
  INITIATIVE_HUE_NAMES,
  putInitiative,
  readTimestampDay,
} from "./initiative-form";

const PROJECTS = [{ id: "web" }, { id: "api" }];

const buildInitiative = (overrides: Partial<Initiative> = {}): Initiative => ({
  id: "i1",
  name: "Gift card refunds",
  intent: "Refund to the card",
  hue: INITIATIVE_HUES[0],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

describe("initiative-form", () => {
  it("gives every hue a unique name, picks the least-used hue, and round-trips target days", () => {
    const names = INITIATIVE_HUES.map((hue) => INITIATIVE_HUE_NAMES[hue]);
    expect(new Set(names).size).toBe(INITIATIVE_HUES.length);

    expect(chooseNewInitiativeHue([])).toBe(INITIATIVE_HUES[0]);
    expect(chooseNewInitiativeHue([{ hue: INITIATIVE_HUES[0] }])).toBe(INITIATIVE_HUES[1]);
    expect(chooseNewInitiativeHue([{ hue: INITIATIVE_HUES[0] }, { hue: INITIATIVE_HUES[1] }])).toBe(
      INITIATIVE_HUES[2],
    );
    const once = INITIATIVE_HUES.map((hue) => ({ hue }));
    expect(chooseNewInitiativeHue(once)).toBe(INITIATIVE_HUES[0]);
    expect(chooseNewInitiativeHue([...once, { hue: INITIATIVE_HUES[0] }])).toBe(INITIATIVE_HUES[1]);
    const unevenly = INITIATIVE_HUES.flatMap((hue): { hue: InitiativeHue }[] =>
      hue === INITIATIVE_HUES[2] ? [{ hue }] : [{ hue }, { hue }],
    );
    expect(chooseNewInitiativeHue(unevenly)).toBe(INITIATIVE_HUES[2]);

    const timestamp = convertDayToTimestamp("2026-03-14");
    expect(timestamp).toBeDefined();
    const start = new Date(timestamp ?? "");
    expect([start.getFullYear(), start.getMonth(), start.getDate()]).toEqual([2026, 2, 14]);
    expect([start.getHours(), start.getMinutes(), start.getSeconds()]).toEqual([0, 0, 0]);
    expect(readTimestampDay(timestamp ?? "")).toBe("2026-03-14");
    expect(convertDayToTimestamp("")).toBeUndefined();
    expect(convertDayToTimestamp("2026-03")).toBeUndefined();
  });

  it("builds new-initiative drafts and trimmed create inputs", () => {
    expect(buildNewInitiativeDraft([{ hue: INITIATIVE_HUES[0] }], PROJECTS, "api")).toEqual({
      name: "",
      intent: "",
      target: "",
      targetDay: "",
      projectId: "api",
      hue: INITIATIVE_HUES[1],
    });
    expect(buildNewInitiativeDraft([], PROJECTS, "gone").projectId).toBeNull();
    expect(buildNewInitiativeDraft([], PROJECTS, null).projectId).toBeNull();

    expect(
      buildInitiativeCreateInput({
        ...buildNewInitiativeDraft([], PROJECTS, null),
        name: "  Gift card refunds ",
      }),
    ).toEqual({ name: "Gift card refunds", hue: INITIATIVE_HUES[0] });

    expect(
      buildInitiativeCreateInput({
        name: "Gift card refunds",
        intent: "Refund to the card",
        target: "Live by the spring sale",
        targetDay: "2026-03-14",
        projectId: "web",
        hue: INITIATIVE_HUES[4],
      }),
    ).toEqual({
      name: "Gift card refunds",
      intent: "Refund to the card",
      target: "Live by the spring sale",
      targetDate: convertDayToTimestamp("2026-03-14"),
      projectId: "web",
      hue: INITIATIVE_HUES[4],
    });
  });

  it("diffs initiative updates, preserves untouched target dates, clears emptied fields, and handles unlisted projects", () => {
    const initiative = buildInitiative({
      target: "Live by spring",
      targetDate: "2026-03-14T09:30:00.000Z",
      projectId: "web",
    });
    const draft = buildInitiativeDraft(initiative, PROJECTS);

    expect(buildInitiativeUpdateInput(initiative, draft, PROJECTS)).toBeNull();
    expect(
      buildInitiativeUpdateInput(
        initiative,
        { ...draft, name: " Refunds ", hue: INITIATIVE_HUES[3] },
        PROJECTS,
      ),
    ).toEqual({ name: "Refunds", hue: INITIATIVE_HUES[3] });
    expect(buildInitiativeUpdateInput(initiative, { ...draft, intent: "New" }, PROJECTS)).toEqual({
      intent: "New",
    });
    expect(
      buildInitiativeUpdateInput(
        initiative,
        { ...draft, target: "  ", targetDay: "", projectId: null },
        PROJECTS,
      ),
    ).toEqual({ target: null, targetDate: null, projectId: null });
    expect(
      buildInitiativeUpdateInput(initiative, { ...draft, targetDay: "2026-04-01" }, PROJECTS),
    ).toEqual({ targetDate: convertDayToTimestamp("2026-04-01") });

    const stale = buildInitiative({ projectId: "gone" });
    const staleDraft = buildInitiativeDraft(stale, PROJECTS);
    expect(staleDraft.projectId).toBeNull();
    expect(buildInitiativeUpdateInput(stale, staleDraft, PROJECTS)).toBeNull();
    expect(
      buildInitiativeUpdateInput(stale, { ...staleDraft, projectId: "api" }, PROJECTS),
    ).toEqual({ projectId: "api" });
  });

  it("inserts, updates in place, and removes closed Initiatives in creation order", () => {
    const first = buildInitiative({ id: "a", createdAt: "2026-01-01T00:00:00.000Z" });
    const second = buildInitiative({ id: "b", createdAt: "2026-01-02T00:00:00.000Z" });
    const third = buildInitiative({ id: "c", createdAt: "2026-01-03T00:00:00.000Z" });
    const last = buildInitiative({ id: "d", createdAt: "2026-01-04T00:00:00.000Z" });

    expect(putInitiative([first, third], second).map((each) => each.id)).toEqual(["a", "b", "c"]);
    expect(putInitiative([first, third], last).map((each) => each.id)).toEqual(["a", "c", "d"]);
    expect(putInitiative([], first)).toEqual([first]);

    const renamed = { ...first, name: "Renamed" };
    expect(putInitiative([first, third], renamed)).toEqual([renamed, third]);

    const closed = { ...first, closedAt: "2026-02-01T00:00:00.000Z" };
    expect(putInitiative([first, third], closed)).toEqual([third]);
  });
});
