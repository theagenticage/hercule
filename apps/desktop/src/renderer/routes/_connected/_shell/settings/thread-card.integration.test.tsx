/**
 * Tests Settings > Thread card: one switch per kind of thing each active
 * plugin declares, and Hercule's two, each saved with `settings.update` as
 * soon as it is pressed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildSourcePlugin } from "@hercule/client-core/inbox/testing";
import type { PluginDetail, SettingsPatch, SettingsState } from "@hercule/contract";
import { forgetLastSettingsSection } from "../../../../app/last-settings-section";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  type Call,
} from "../../../../app/testing";

afterEach(forgetLastSettingsSection);

/** GitHub, with a pull request, an issue and a repository, which a card never draws. */
const GITHUB: PluginDetail = (() => {
  const plugin = buildSourcePlugin("github", "GitHub", [
    { word: "github/pull-request" },
    { word: "github/issue" },
    { word: "github/repository", pace: "context" },
  ]);
  const nouns = ["pull request", "issue", "repository"];
  return {
    ...plugin,
    entityKinds: plugin.entityKinds.map((kind, index) => ({ ...kind, noun: nouns[index]! })),
  };
})();

/** Opens the section with `user` saved, answering each save as the controller does. */
const openSection = async (user: SettingsState["user"]) => {
  let stored: SettingsState = { controller: {}, user };
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, plugins: [GITHUB] }),
    "GET /api/v1/settings": () => ({ body: stored }),
    "PATCH /api/v1/settings": (call) => {
      stored = { ...stored, user: { ...stored.user, ...(call.body as SettingsPatch).user } };
      return { body: stored };
    },
  });
  await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
    path: "/settings/thread-card",
  });
  await screen.findByRole("heading", { level: 1, name: "Thread card" });
  return calls;
};

const listPatches = (calls: readonly Call[]): unknown[] =>
  calls
    .filter((call) => call.method === "PATCH" && call.path === "/api/v1/settings")
    .map((call) => call.body);

const findSwitch = (section: string, name: string): HTMLElement =>
  within(screen.getByRole("heading", { level: 2, name: section }).closest("section")!).getByRole(
    "switch",
    { name },
  );

describe("Settings > Thread card", () => {
  it("lists the kinds each plugin declares, then Hercule's two, as saved", async () => {
    await openSection({
      "ui.threadCard.hiddenKinds": ["github/issue"],
      "ui.threadCard.subagents": true,
    });

    // A repository is a place, which a card never draws, so it has no switch.
    expect(
      within(
        screen.getByRole("heading", { level: 2, name: "GitHub" }).closest("section")!,
      ).getAllByRole("switch"),
    ).toHaveLength(2);
    expect(findSwitch("GitHub", "Pull requests").getAttribute("aria-checked")).toBe("true");
    expect(findSwitch("GitHub", "Issues").getAttribute("aria-checked")).toBe("false");
    expect(findSwitch("Hercule", "Linked").getAttribute("aria-checked")).toBe("true");
    expect(findSwitch("Hercule", "List subagents one by one").getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("saves each switch as it is pressed, without undoing the one pressed before", async () => {
    const calls = await openSection({});

    await userEvent.click(findSwitch("GitHub", "Pull requests"));
    await userEvent.click(findSwitch("GitHub", "Issues"));
    await userEvent.click(findSwitch("Hercule", "Linked"));
    await userEvent.click(findSwitch("Hercule", "List subagents one by one"));

    await waitFor(() => {
      expect(listPatches(calls)).toEqual([
        { user: { "ui.threadCard.hiddenKinds": ["github/pull-request"] } },
        { user: { "ui.threadCard.hiddenKinds": ["github/pull-request", "github/issue"] } },
        { user: { "ui.threadCard.hideLinked": true } },
        { user: { "ui.threadCard.subagents": true } },
      ]);
    });
    expect(findSwitch("GitHub", "Issues").getAttribute("aria-checked")).toBe("false");
    expect(findSwitch("Hercule", "Linked").getAttribute("aria-checked")).toBe("false");
  });
});
