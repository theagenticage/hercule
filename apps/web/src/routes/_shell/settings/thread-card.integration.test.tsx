/**
 * Tests Settings > Thread card: one switch per kind of thing each active
 * plugin declares, and Hercule's two, each saved with `settings.update` as
 * soon as it is pressed.
 */
import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildSourcePlugin } from "@hercule/client-core/inbox/testing";
import type { PluginDetail, SettingsPatch, SettingsState } from "@hercule/contract";
import { renderApp, stubApi, type Call } from "../../../app/testing";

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

/**
 * Opens the screen with `user` saved, answering each save as the controller
 * does, after `delay` ms.
 */
const openScreen = async (user: SettingsState["user"], delay = 0) => {
  let stored: SettingsState = {
    controller: {},
    user: { "onboarding.completedSteps": ["timezone", "assistant"], ...user },
  };
  const api = stubApi({
    "GET /api/v1/setup": { body: { complete: true } },
    "GET /api/v1/settings": () => ({ body: stored }),
    "GET /api/v1/plugins": { body: [GITHUB] },
    "PATCH /api/v1/settings": async (call: Call) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      stored = { ...stored, user: { ...stored.user, ...(call.body as SettingsPatch).user } };
      return { body: stored };
    },
  });
  await renderApp({ path: "/settings/thread-card", api: api.fetch, token: "held" });
  await screen.findByText("Thread card · Hercule");
  return api;
};

const listPatches = (calls: readonly Call[]): unknown[] =>
  calls
    .filter((call) => call.method === "PATCH" && call.path === "/api/v1/settings")
    .map((call) => call.body);

/** Returns the switch `name` in the card labelled `card`. */
const findSwitch = (card: string, name: string): HTMLElement =>
  within(screen.getByText(card).closest("section")!).getByRole("switch", { name });

describe("Settings > Thread card", () => {
  it("is in the settings' list, after Threads", async () => {
    await openScreen({});
    const nav = screen.getByRole("navigation", { name: "Settings" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((link) => link.textContent);
    expect(labels.slice(1, 3)).toEqual(["Threads", "Thread card"]);
  });

  it("lists the kinds each plugin declares, then Hercule's two, as saved", async () => {
    await openScreen({
      "ui.threadCard.hiddenKinds": ["github/issue"],
      "ui.threadCard.subagents": true,
    });

    // A repository is a place, which a card never draws, so it has no switch.
    expect(
      within(screen.getByText("Thread card · GitHub").closest("section")!).getAllByRole("switch"),
    ).toHaveLength(2);
    expect(findSwitch("Thread card · GitHub", "Pull requests").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(findSwitch("Thread card · GitHub", "Issues").getAttribute("aria-checked")).toBe("false");
    expect(findSwitch("Thread card · Hercule", "Linked").getAttribute("aria-checked")).toBe("true");
    expect(findSwitch("Thread card · Hercule", "Subagents").getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("saves Linked and the subagents as soon as each is pressed", async () => {
    const user = userEvent.setup();
    const api = await openScreen({});

    await user.click(findSwitch("Thread card · Hercule", "Linked"));
    await waitFor(() => {
      expect(findSwitch("Thread card · Hercule", "Linked").getAttribute("aria-checked")).toBe(
        "false",
      );
    });
    await user.click(findSwitch("Thread card · Hercule", "Subagents"));
    await waitFor(() => {
      expect(findSwitch("Thread card · Hercule", "Subagents").getAttribute("aria-checked")).toBe(
        "true",
      );
    });

    expect(listPatches(api.calls)).toEqual([
      { user: { "ui.threadCard.hideLinked": true } },
      { user: { "ui.threadCard.subagents": true } },
    ]);
    expect(await screen.findByRole("status")).toBeDefined();
  });

  it("never undoes one kind's switch with another pressed before the first save answered", async () => {
    const user = userEvent.setup();
    const api = await openScreen({}, 50);

    await user.click(findSwitch("Thread card · GitHub", "Pull requests"));
    await user.click(findSwitch("Thread card · GitHub", "Issues"));

    await waitFor(() => {
      expect(findSwitch("Thread card · GitHub", "Issues").getAttribute("aria-checked")).toBe(
        "false",
      );
    });
    expect(findSwitch("Thread card · GitHub", "Pull requests").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(listPatches(api.calls)).toEqual([
      { user: { "ui.threadCard.hiddenKinds": ["github/pull-request"] } },
      { user: { "ui.threadCard.hiddenKinds": ["github/pull-request", "github/issue"] } },
    ]);
  });
});
