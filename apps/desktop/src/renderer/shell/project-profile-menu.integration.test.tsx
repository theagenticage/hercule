/**
 * Tests a project's context menu in the sidebar: it opens on a right-click
 * of the project's heading and stays open once the button is released,
 * checks the project's Model Profile (None for a profile that was deleted),
 * and writes `project.update` when a choice is taken.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ModelProfile, Project } from "@hercule/contract";
import {
  buildErrorBody,
  buildSidebarHandlers,
  BY_PROJECT_SETTINGS,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_MODEL_PROFILE,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubLightDismiss,
  type Call,
  type Handler,
} from "../app/testing";

beforeEach(() => {
  stubElementSize(272, 800);
});

const MAIN: ModelProfile = FIXTURE_MODEL_PROFILE;
const QUICK: ModelProfile = {
  ...FIXTURE_MODEL_PROFILE,
  id: "01a06d02-7800-7000-8000-000000000002",
  name: "Quick fixes",
};

const [WEBSHOP] = SIDEBAR_FIXTURE.projects;

/** Returns the requests sent to `PATCH /projects/:id` for the webshop project. */
const readUpdates = (calls: readonly Call[]): readonly Call[] =>
  calls.filter(
    (call) => call.method === "PATCH" && call.path === `/api/v1/projects/${WEBSHOP!.id}`,
  );

/**
 * Starts the app with the controller holding `profiles` and the webshop
 * project as `project`, and returns the sidebar's list. `update` answers
 * `PATCH /projects/:id`.
 */
const startApp = async ({
  project = WEBSHOP!,
  profiles = [MAIN, QUICK],
  update = (): { body: Project } => ({ body: project }),
}: {
  readonly project?: Project;
  readonly profiles?: readonly ModelProfile[];
  readonly update?: Handler;
} = {}) => {
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      projects: [project, ...SIDEBAR_FIXTURE.projects.slice(1)],
      modelProfiles: profiles,
    }),
    ...BY_PROJECT_SETTINGS,
    [`PATCH /api/v1/projects/${project.id}`]: update,
  });
  await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }));
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  return { calls, nav };
};

/** Returns the heading in `nav` whose text starts with `text`. */
const getHeading = (nav: HTMLElement, text: string): HTMLElement =>
  within(nav)
    .getAllByRole("heading")
    .find((each) => each.textContent?.startsWith(text))!;

/** Starts the app as `startApp` does, right-clicks the webshop heading, and returns the menu it opens. */
const openMenu = async (options: Parameters<typeof startApp>[0] = {}) => {
  const { calls, nav } = await startApp(options);
  fireEvent.contextMenu(getHeading(nav, "webshop"), { clientX: 40, clientY: 90 });
  await waitFor(() => {
    expect(findMenu()).not.toBeNull();
  });
  const menu = findMenu()!;
  expect(menu.getAttribute("aria-label")).toBe("webshop");
  return { calls, nav, menu };
};

// jsdom hides a popover until it matches `:popover-open`, which its
// `showPopover` stub never sets. So the menu's queries pass `hidden: true`, and
// find the menu and its choices without a `name`, because an element jsdom
// hides has no accessible name.

/**
 * Returns the project menu, or `null` when none is mounted. The draft's own
 * menus are in the page too, so the role `menu` does not name this one.
 */
const findMenu = (): HTMLElement | null => document.querySelector<HTMLElement>(".project-menu");

/** Returns the choice in `menu` named `name`. */
const getChoice = (menu: HTMLElement, name: string): HTMLElement =>
  within(menu)
    .getAllByRole("menuitemradio", { hidden: true })
    .find((item) => item.textContent === name)!;

/** Returns the names of the choices in `menu` that are checked. */
const readChecked = (menu: HTMLElement): readonly string[] =>
  within(menu)
    .getAllByRole("menuitemradio", { checked: true, hidden: true })
    .map((item) => item.textContent ?? "");

describe("a project's context menu", () => {
  it("lists profiles and None, checks None for unset or deleted profiles, and skips No project", async () => {
    const { menu, nav } = await openMenu({
      project: { ...WEBSHOP!, modelProfileId: "01a06d02-7800-7000-8000-0000000000ff" },
    });

    expect(within(menu).getByRole("group", { hidden: true }).getAttribute("aria-labelledby")).toBe(
      within(menu).getByText("Model profile").id,
    );
    expect(
      within(menu)
        .getAllByRole("menuitemradio", { hidden: true })
        .map((item) => item.textContent),
    ).toEqual(["Main", "Quick fixes", "None"]);
    expect(readChecked(menu)).toEqual(["None"]);

    // Clicking the already-checked choice closes the menu without writing.
    await userEvent.click(getChoice(menu, "None"));
    expect(findMenu()).toBeNull();

    // Right-clicking "No project" does not open a menu.
    const notCancelled = fireEvent.contextMenu(getHeading(nav, "No project"), {
      clientX: 40,
      clientY: 400,
    });
    expect(notCancelled).toBe(true);
    expect(findMenu()).toBeNull();
  });

  it("stays open after a right press and release, which light-dismisses a menu that opened in the press", async () => {
    const { nav } = await startApp();
    const heading = getHeading(nav, "webshop");
    const lightDismiss = stubLightDismiss(".project-menu");
    // The menu's code loads on first use; open and close it once, so the press below finds it warm.
    fireEvent.contextMenu(heading, { clientX: 40, clientY: 90 });
    await waitFor(() => {
      expect(findMenu()).not.toBeNull();
    });
    lightDismiss();
    await waitFor(() => {
      expect(findMenu()).toBeNull();
    });

    // One user, so the release belongs to the press.
    const user = userEvent.setup();
    await user.pointer({ keys: "[MouseRight>]", target: heading });
    await user.pointer({ keys: "[/MouseRight]", target: heading });
    await waitFor(() => {
      expect(findMenu()).not.toBeNull();
    });
  });

  it("writes the chosen profile, closes the menu, and refetches projects", async () => {
    const { calls, menu } = await openMenu();
    const countReads = (): number =>
      calls.filter((call) => call.method === "GET" && call.path === "/api/v1/projects").length;
    const readsBefore = countReads();

    await userEvent.click(getChoice(menu, "Quick fixes"));

    await waitFor(() => {
      expect(readUpdates(calls).map((call) => call.body)).toEqual([{ modelProfileId: QUICK.id }]);
    });
    expect(findMenu()).toBeNull();
    await waitFor(() => {
      expect(countReads()).toBeGreaterThan(readsBefore);
    });
  });

  it("checks the project's profile, skips no-op selection, and clears it with None", async () => {
    const { calls, menu, nav } = await openMenu({
      project: { ...WEBSHOP!, modelProfileId: MAIN.id },
      profiles: [MAIN],
    });
    expect(readChecked(menu)).toEqual(["Main"]);

    await userEvent.click(getChoice(menu, "Main"));
    expect(findMenu()).toBeNull();
    expect(readUpdates(calls)).toEqual([]);

    fireEvent.contextMenu(getHeading(nav, "webshop"), { clientX: 40, clientY: 90 });
    await waitFor(() => {
      expect(findMenu()).not.toBeNull();
    });
    await userEvent.click(getChoice(findMenu()!, "None"));
    await waitFor(() => {
      expect(readUpdates(calls).map((call) => call.body)).toEqual([{ modelProfileId: null }]);
    });
  });

  it("shows the controller's error in the toast when the write fails", async () => {
    const { menu } = await openMenu({
      update: () => ({
        status: 400,
        body: buildErrorBody("validation", "That profile does not exist."),
      }),
    });

    await userEvent.click(getChoice(menu, "Quick fixes"));

    const failure = await screen.findByText(
      "Couldn't set the model profile: That profile does not exist.",
    );
    expect(failure.closest("[role=alert]")).not.toBeNull();
  });
});
