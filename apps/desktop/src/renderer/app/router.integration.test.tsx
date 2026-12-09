import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { buildInboxCounts, buildInboxOutline } from "@hercule/client-core/inbox/testing";
import { buildBoard, buildCard } from "@hercule/client-core/work/testing";
import openingSheetCss from "../screens/desk/opening-sheet.css?raw";
import centeredScreenCss from "../screens/centered-screen.css?raw";
import firstRunCss from "../screens/first-run/first-run.css?raw";
import shellCss from "../shell/shell.css?raw";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  neverAnswer,
  refuseConnection,
  renderApp,
  SIDEBAR_FIXTURE,
  startApp,
  stubApi,
  stubIntersectionObserver,
} from "./testing";

/**
 * Tests the app as it starts: through boot's context, the real router, the
 * entry guard and the screen the guard settles on.
 *
 * A window with a hidden title bar can only be moved by its drag regions, so
 * every screen must render them. jsdom drops `-webkit-app-region` when it
 * parses a stylesheet, so a test checks the two halves separately: the screen
 * renders the elements, and their stylesheets set the region.
 */

/**
 * Checks that the stylesheet gives the rule for `.className` the declaration
 * `<property>: <value>`, such as `-webkit-app-region: drag`.
 */
const expectDeclaration = (
  css: string,
  className: string,
  property: string,
  value: string,
): void => {
  // The look-behind keeps `height` from matching inside `line-height`.
  const rule = new RegExp(`\\.${className}\\s*\\{[^}]*(?<![-\\w])${property}:\\s*${value};`);
  expect(css).toMatch(rule);
};

/**
 * Every stylesheet the app's window loads, as text: each one in the renderer
 * but the specimen sheets', which only the specimen tool loads. A glob keeps
 * the list complete as stylesheets are added.
 */
const APP_STYLESHEETS = Object.values(
  import.meta.glob<string>(["../**/*.css", "!../specimens/**"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);

/**
 * Returns the selector of each rule in `stylesheets` that declares
 * `-webkit-app-region: drag`.
 */
const findDragSelectors = (stylesheets: ReadonlyArray<string>): Array<string> =>
  stylesheets.flatMap((css) =>
    Array.from(
      css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{[^}]*-webkit-app-region:\s*drag;/g),
      (match) => match[1]!.trim(),
    ),
  );

/** Returns the selector of each rule in `stylesheets` that declares `-webkit-app-region: no-drag`. */
const findNoDragSelectors = (stylesheets: ReadonlyArray<string>): Array<string> =>
  stylesheets.flatMap((css) =>
    Array.from(
      css
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .matchAll(/([^{}]+)\{[^}]*-webkit-app-region:\s*no-drag;/g),
      (match) => match[1]!.trim(),
    ).flatMap((selectorList) => selectorList.split(/,(?![^(]*\))/).map((each) => each.trim())),
  );

/**
 * Returns the selectors of `selectors` that jsdom can match against an
 * element. A selector with a pseudo-element (`::after`) matches no element.
 */
const keepMatchableSelectors = (selectors: ReadonlyArray<string>): Array<string> =>
  selectors.filter((selector) => {
    if (selector.includes("::")) return false;
    try {
      document.querySelector(selector);
      return true;
    } catch {
      return false;
    }
  });

const CONTROLS = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * Returns the controls of the screen frame `frameSelector` that are not in its
 * scrolling page `pageSelector`, and that no `no-drag` rule covers: the
 * control itself or an element around it.
 */
const findDraggableControls = (frameSelector: string, pageSelector: string): Array<string> => {
  const frame = document.querySelector(frameSelector);
  expect(frame, `the screen ${frameSelector} is on the page`).not.toBeNull();
  const noDrag = keepMatchableSelectors(findNoDragSelectors(APP_STYLESHEETS)).join(",");
  return Array.from(frame!.querySelectorAll<HTMLElement>(CONTROLS))
    .filter((control) => control.closest(pageSelector) === null)
    .filter((control) => control.closest(noDrag) === null)
    .map((control) => control.outerHTML.slice(0, 120));
};

const HOW_TO_FIX =
  "These controls float over the screen but are not `-webkit-app-region: no-drag`. In the window's top 52px, a click on one drags the window. Add a no-drag rule for them in their stylesheet.";

describe("where the app starts", () => {
  it("routes to /first-run when no controller, setup is incomplete, or first-run is in progress", async () => {
    expect((await renderApp(createFakeBridge())).router.state.location.pathname).toBe("/first-run");
    cleanup();

    stubApi({ "GET /api/v1/setup": { body: { complete: false } } });
    expect(
      (await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }))).router
        .state.location.pathname,
    ).toBe("/first-run");
    cleanup();

    stubApi(buildSidebarHandlers(SIDEBAR_FIXTURE));
    expect(
      (
        await renderApp(
          createFakeBridge({
            controllerUrl: CONTROLLER_URL,
            token: "bearer",
            firstRun: { putOff: ["github"] },
          }),
        )
      ).router.state.location.pathname,
    ).toBe("/first-run");
  });

  it("routes to /login without token, / with token (redirecting off /login), and /connect when unreachable", async () => {
    stubApi();
    expect(
      (await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL }))).router.state.location
        .pathname,
    ).toBe("/login");
    expect(screen.getByRole("textbox", { name: "Username" })).toBeTruthy();
    cleanup();

    stubApi();
    const { router } = await renderApp(
      createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    );
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getAllByRole("main")).toHaveLength(1);
    await act(() => router.navigate({ to: "/login" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    cleanup();

    stubApi({ "GET /api/v1/setup": refuseConnection });
    const unreachable = await renderApp(
      createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    );
    expect(unreachable.router.state.location.pathname).toBe("/connect");
    expect(screen.getByRole("alert").textContent).toBe(
      `Could not reach ${CONTROLLER_URL}. Check that the controller is running.`,
    );
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(CONTROLLER_URL);
  });
});

describe("a saved controller that does not answer at launch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const startWithHungController = async () => {
    vi.useFakeTimers();
    stubApi({ "GET /api/v1/setup": neverAnswer });
    return startApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }));
  };

  it("shows connecting after 1s and falls back to /connect after 5s", async () => {
    const { router } = await startWithHungController();
    await act(() => vi.advanceTimersByTimeAsync(900));
    expect(screen.queryByText(`Connecting to ${CONTROLLER_URL}…`)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByText(`Connecting to ${CONTROLLER_URL}…`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(3800));
    expect(router.state.location.pathname).toBe("/");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(router.state.location.pathname).toBe("/connect");
    expect(screen.getByRole("alert").textContent).toBe(
      `Could not reach ${CONTROLLER_URL}. Check that the controller is running.`,
    );
  });

  it("leads to /connect on Change and stays there when the abandoned setup read times out", async () => {
    const { router } = await startWithHungController();
    await act(() => vi.advanceTimersByTimeAsync(1100));
    act(() => {
      screen.getByRole("button", { name: "Change" }).click();
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(router.state.location.pathname).toBe("/connect");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(router.state.location.pathname).toBe("/connect");
    expect(router.state.location.search).toEqual({});
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the drag regions", () => {
  it("renders one exclusive drag strip in the shell and drag regions on connect/first-run screens", async () => {
    stubApi();
    await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }));
    expect(document.querySelectorAll(".drag-strip")).toHaveLength(1);
    expect(document.querySelector(".app > .drag-strip:first-child")).not.toBeNull();
    expectDeclaration(shellCss, "drag-strip", "-webkit-app-region", "drag");
    expectDeclaration(shellCss, "drag-strip", "position", "absolute");
    expectDeclaration(shellCss, "drag-strip", "height", "52px");
    expectDeclaration(shellCss, "drag-strip", "pointer-events", "none");
    const dragElements = findDragSelectors(APP_STYLESHEETS).flatMap((selector) =>
      Array.from(document.querySelectorAll(selector)),
    );
    expect(dragElements).toEqual([document.querySelector(".drag-strip")]);
    cleanup();

    await renderApp(createFakeBridge(), { path: "/connect" });
    expect(document.querySelector(".centered-screen > .centered-column")).not.toBeNull();
    expectDeclaration(centeredScreenCss, "centered-screen", "-webkit-app-region", "drag");
    expectDeclaration(centeredScreenCss, "centered-column", "-webkit-app-region", "no-drag");
    cleanup();

    await renderApp(createFakeBridge());
    expect(document.querySelector(".fr > .fr-panel")).not.toBeNull();
    expectDeclaration(firstRunCss, "fr", "-webkit-app-region", "drag");
    expect(firstRunCss).toMatch(
      /\.fr-panel,\s*\.fr-ladder\s*\{[^}]*-webkit-app-region:\s*no-drag;/,
    );
  });
});

describe("the controls that float over a screen", () => {
  beforeEach(() => {
    stubIntersectionObserver();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("excludes floating controls on Work, Inbox, and opened sheets from the drag strip", async () => {
    stubApi({
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
      "GET /api/v1/tasks/board": {
        body: buildBoard(
          buildCard("01a06d02-7e00-7000-8000-000000000001", {
            title: "Cache delivery slot lookups",
            projectId: SIDEBAR_FIXTURE.projects[0]!.id,
          }),
        ),
      },
      "GET /api/v1/tasks": { body: { items: [] } },
    });
    await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
      path: "/work",
    });
    await screen.findByRole("button", { name: /^Cache delivery slot lookups/ });
    expect(document.querySelector(".work-desk .desk-toolbar")).not.toBeNull();
    expect(findDraggableControls(".work-desk", ".board-scroll"), HOW_TO_FIX).toEqual([]);
    cleanup();

    stubApi({
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
      "GET /api/v1/external-entities/inbox/count": { body: buildInboxCounts() },
      "GET /api/v1/external-entities/inbox/outline": { body: buildInboxOutline() },
    });
    await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
      path: "/inbox",
    });
    await screen.findByRole("heading", { name: "Inbox" });
    expect(document.querySelector(".ib .ib-bar")).not.toBeNull();
    expect(
      findDraggableControls(".ib", ".ib-rail, .ib-list, .ib-edge, .ib-pane"),
      HOW_TO_FIX,
    ).toEqual([]);

    expect(findNoDragSelectors([openingSheetCss])).toContain(".opening-sheet");
  });
});
