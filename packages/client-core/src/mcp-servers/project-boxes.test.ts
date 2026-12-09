import { describe, expect, it } from "vitest";
import { buildProject } from "../threads/workspaces.testing";
import {
  buildProjectBoxes,
  decideProjectBoxWrite,
  describeProjectRefusal,
  describeServerRemoval,
  describeTickedBoxes,
} from "./project-boxes";
import { LINEAR, SENTRY_HOBBY, SENTRY_WORK, buildServer, buildViews } from "./testing";

const VIEWS = buildViews([SENTRY_WORK, SENTRY_HOBBY, LINEAR]);
const SERVERS = VIEWS.map((view) => view.server);
const [WORK, HOBBY] = VIEWS;
const WEBSHOP = { ...buildProject("p-shop", "webshop"), mcpServerIds: ["s-work"] };
const BLOG = buildProject("p-blog", "blog");

describe("project boxes and refusals", () => {
  it("builds project and default boxes with ticked state, takenBy conflicts, and ticked counts", () => {
    const boxes = buildProjectBoxes(HOBBY!, VIEWS, [WEBSHOP, BLOG], ["s-hobby"]);
    expect(boxes.map((box) => [box.target.kind, box.ticked])).toEqual([
      ["project", false],
      ["project", false],
      ["default", true],
    ]);

    const [workShop] = buildProjectBoxes(WORK!, VIEWS, [WEBSHOP], []);
    expect(workShop).toMatchObject({ ticked: true, takenBy: null });

    const [shop, blog, fallback] = buildProjectBoxes(HOBBY!, VIEWS, [WEBSHOP, BLOG], ["s-linear"]);
    expect(shop?.takenBy?.server.id).toBe("s-work");
    expect(blog?.takenBy).toBeNull();
    expect(fallback?.takenBy).toBeNull();

    expect(describeTickedBoxes(buildProjectBoxes(WORK!, VIEWS, [WEBSHOP, BLOG], ["s-work"]))).toBe(
      "2 of 3",
    );
  });

  it("describes project and default-list conflict refusals with code spans, or null when unblocked", () => {
    const [shop, blog, fallback] = buildProjectBoxes(HOBBY!, VIEWS, [WEBSHOP, BLOG], ["s-work"]);

    const projectRefusal = describeProjectRefusal(shop!, HOBBY!);
    expect(projectRefusal?.sentence).toEqual([
      { text: "webshop", code: true },
      { text: " already uses ", code: false },
      { text: "sentry", code: true },
      { text: " ", code: false },
      { text: "work", code: true },
      {
        text: ". One project cannot name both: their tools would get the same names.",
        code: false,
      },
    ]);
    expect(projectRefusal?.use).toEqual([
      { text: "Use ", code: false },
      { text: "sentry", code: true },
      { text: " ", code: false },
      { text: "hobby", code: true },
    ]);
    expect(projectRefusal?.keep.map((part) => part.text).join("")).toBe("Keep sentry work");
    expect(describeProjectRefusal(blog!, HOBBY!)).toBeNull();

    const defaultRefusal = describeProjectRefusal(fallback!, HOBBY!);
    expect(defaultRefusal?.sentence).toEqual([
      { text: "Threads without a project already use ", code: false },
      { text: "sentry", code: true },
      { text: " ", code: false },
      { text: "work", code: true },
      { text: ". One list cannot name both: their tools would get the same names.", code: false },
    ]);
    expect(defaultRefusal?.use.map((part) => part.text).join("")).toBe("Use sentry hobby");
    expect(defaultRefusal?.keep.map((part) => part.text).join("")).toBe("Keep sentry work");
  });

  it("decides tick, untick, and swap writes or conflict refusals", () => {
    expect(decideProjectBoxWrite(["s-linear"], SERVERS, HOBBY!.server, "tick")).toEqual({
      kind: "write",
      mcpServerIds: ["s-linear", "s-hobby"],
    });
    expect(decideProjectBoxWrite(["s-work", "s-linear"], SERVERS, HOBBY!.server, "tick")).toEqual({
      kind: "refused",
      occupantId: WORK!.server.id,
    });
    expect(
      decideProjectBoxWrite(["s-new", "s-hobby", "s-linear"], SERVERS, HOBBY!.server, "untick"),
    ).toEqual({ kind: "write", mcpServerIds: ["s-new", "s-linear"] });
    expect(decideProjectBoxWrite(["s-work"], SERVERS, HOBBY!.server, "untick")).toEqual({
      kind: "write",
      mcpServerIds: ["s-work"],
    });
    expect(
      decideProjectBoxWrite(["s-work", "s-linear"], SERVERS, HOBBY!.server, { swapFrom: "s-work" }),
    ).toEqual({ kind: "write", mcpServerIds: ["s-hobby", "s-linear"] });

    const threeViews = buildViews([
      SENTRY_WORK,
      SENTRY_HOBBY,
      buildServer("s-third", "sentry", "c-work"),
    ]);
    expect(
      decideProjectBoxWrite(
        ["s-work"],
        threeViews.map((view) => view.server),
        HOBBY!.server,
        { swapFrom: "s-third" },
      ),
    ).toEqual({ kind: "refused", occupantId: "s-work" });
    expect(
      decideProjectBoxWrite(["s-linear"], SERVERS, HOBBY!.server, { swapFrom: "s-work" }),
    ).toEqual({ kind: "write", mcpServerIds: ["s-linear", "s-hobby"] });
  });

  it("describes server removal impact across projects and default list", () => {
    expect(describeServerRemoval("s-work", [BLOG], []).naming).toBe("No project names it.");
    expect(describeServerRemoval("s-work", [WEBSHOP, BLOG], []).naming).toBe("webshop names it.");
    expect(describeServerRemoval("s-work", [WEBSHOP, BLOG], ["s-work"]).naming).toBe(
      "webshop and threads without a project name it.",
    );
    expect(describeServerRemoval("s-work", [BLOG], ["s-work"]).naming).toBe(
      "threads without a project names it.",
    );
    expect(describeServerRemoval("s-work", [], []).effect).toBe(
      "Every project's list and every thread's list drops it, and a running thread loses its tools at once.",
    );
  });
});
