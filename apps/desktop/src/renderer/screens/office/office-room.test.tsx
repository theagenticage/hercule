import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { RoomContents } from "@hercule/client-core";
import { buildProject } from "@hercule/client-core/threads/testing";
import { buildLook } from "../../faces";
import { OfficeRoom, type RoomShot } from ".";

/** The assistant the first run seats in the club chair. */
const HERCULE = { id: "a-hercule", name: "Hercule" };

/** The room before anything is set up: the lights off and nothing in it but the shell and its dressing. */
const BARE: RoomContents = {
  lightsOn: false,
  wing: null,
  yourDesk: false,
  assistant: null,
  triage: null,
  gitHubAccount: null,
};

/** The room once the first run is done: every piece in it. */
const FURNISHED: RoomContents = {
  lightsOn: true,
  wing: {
    runnerName: "studio-mac",
    note: "this Mac · 6 desks",
    deskCount: 6,
    firstThread: { projectId: "p-webshop", projectName: "webshop" },
  },
  yourDesk: true,
  assistant: HERCULE,
  triage: { note: "reads GitHub" },
  gitHubAccount: "rogier",
};

/** The projects the room tints desks from: webshop, first, takes the first tint. */
const PROJECTS = [buildProject("p-webshop", "webshop")];

let reduceMotion = false;

beforeEach(() => {
  reduceMotion = false;
  // jsdom lays nothing out, so the stage is given the size of a 1440 by 900 window.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1440);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  window.matchMedia = (query: string) =>
    ({
      matches: query === "(prefers-reduced-motion: reduce)" && reduceMotion,
    }) as MediaQueryList;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Renders the room with `contents` at `shot` and returns its root element, with a function to change both. */
function renderRoom(contents: RoomContents, shot: RoomShot = "room") {
  const { container, rerender } = render(
    <OfficeRoom contents={contents} projects={PROJECTS} shot={shot} />,
  );
  return {
    room: container.querySelector<HTMLElement>(".office-room")!,
    change: (next: RoomContents, nextShot: RoomShot = shot) => {
      rerender(<OfficeRoom contents={next} projects={PROJECTS} shot={nextShot} />);
    },
  };
}

/** Returns the visible text of every label over `room`, in order. */
const readLabels = (room: HTMLElement): string[] =>
  [...room.querySelectorAll(".tag")].map((tag) => tag.textContent);

describe("OfficeRoom", () => {
  it("renders veil at zero size, then bare/furnished pieces (desk, assistant by id, wing tint, triage/GitHub) without idle animations", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValueOnce(0);
    expect(renderRoom(FURNISHED).room.querySelector("svg")).toBeNull();
    cleanup();

    const { room, change } = renderRoom(BARE);
    expect(room.dataset.lights).toBe("off");
    expect(room.querySelector("svg.floor")?.getAttribute("aria-label")).toBe(
      "Your office, furnished as you set it up",
    );
    expect(readLabels(room)).toEqual([]);

    // Assistant face derives hue from id, not name.
    const fromId = buildLook(HERCULE.id).hue;
    expect(fromId).not.toBe(buildLook(HERCULE.name).hue);
    change({ ...BARE, lightsOn: true, yourDesk: true, assistant: HERCULE });
    expect(room.dataset.lights).toBe("on");
    expect(room.querySelector<SVGSVGElement>(".cr")?.style.getPropertyValue("--hue")).toBe(
      `var(--hue-${fromId})`,
    );
    expect(readLabels(room)).toEqual(["Your desk", "Herculeyour assistant"]);

    // Wing draws up to 8 desks and tints the first thread's blotter; close shot clips off-stage labels.
    cleanup();
    const wingOnly = renderRoom({ ...BARE, wing: FURNISHED.wing }, "wing").room;
    expect(wingOnly.querySelectorAll(".desk-top")).toHaveLength(6);
    expect(
      [...wingOnly.querySelectorAll<SVGElement>(".blotter")]
        .filter((b) => b.style.fill !== "")
        .map((b) => b.style.fill),
    ).toEqual(["var(--proj-webshop)"]);
    cleanup();
    const wingRoom = renderRoom(FURNISHED, "wing").room;
    expect(readLabels(wingRoom)).toContain("New threadwebshop");
    expect(readLabels(wingRoom)).not.toContain("Your desk");
    expect(wingRoom.querySelector("animate, animateMotion, animateTransform")).toBeNull();

    // Triage with and without GitHub plaque/tube.
    cleanup();
    const triageBare = renderRoom(
      { ...BARE, triage: { note: "no Connections yet" } },
      "triage",
    ).room;
    expect(triageBare.querySelector(".tube--main")).toBeNull();
    expect(readLabels(triageBare)).toEqual(["Triageno Connections yet"]);
    cleanup();
    const triageLinked = renderRoom(
      { ...BARE, triage: { note: "reads GitHub" }, gitHubAccount: "rogier" },
      "triage",
    ).room;
    expect(triageLinked.querySelector(".plaque-mark")).not.toBeNull();
    expect(triageLinked.querySelector(".tube--main")).not.toBeNull();
    expect(readLabels(triageLinked)).toEqual(["GitHubrogier", "Triagereads GitHub"]);
  });

  it("settles arriving furniture/characters on arrival layers, delays during camera moves, and skips motion under Reduce motion", () => {
    const { room, change } = renderRoom(BARE);
    change({ ...BARE, yourDesk: true });
    const arrival = room.querySelector(".room-arrival")!;
    expect(arrival.querySelector(".hat")).not.toBeNull();
    fireEvent.animationEnd(arrival, { animationName: "room-settle" });
    expect(room.querySelector(".room-arrival")).toBeNull();
    expect(room.querySelector("svg.floor .hat")).not.toBeNull();

    // Character arrives on character layer; camera move marks arrival late.
    change({ ...BARE, yourDesk: true, assistant: HERCULE });
    expect(room.querySelector(".room-arrival--character .cr--asleep")).not.toBeNull();
    change({ ...BARE, yourDesk: true, assistant: HERCULE, wing: FURNISHED.wing }, "wing");
    expect(room.querySelector<HTMLElement>(".room-camera")!.style.transform).toBe("none");
    expect(room.querySelector(".room-arrival.is-late")).not.toBeNull();

    // Under Reduce motion, updates in place with no arrival layer.
    cleanup();
    reduceMotion = true;
    const reduced = renderRoom(BARE, "room");
    reduced.change({ ...BARE, yourDesk: true }, "your-desk");
    expect(reduced.room.querySelector(".room-arrival")).toBeNull();
    expect(reduced.room.querySelector("svg.floor .hat")).not.toBeNull();
  });
});
