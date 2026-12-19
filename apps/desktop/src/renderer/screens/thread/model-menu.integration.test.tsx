/**
 * Tests the composer's model menu opened from the pill, against the stubbed
 * controller: that opening it and unfolding a profile make no request, that a
 * clicked head leaves the draft's model alone and is remembered across close
 * and reopen, and that the "New" rows send one `modelProfile.update` for Add
 * and "Not now", leave the menu open, and show a refusal under the row's lane.
 *
 * jsdom has no popover API, so the test sends the `toggle` event the browser
 * sends when the popover opens or closes.
 */
import { describe, expect, it } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ModelProfile, ModelProfileUpdateInput } from "@hercule/contract";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  FIXTURE_MODEL_PROFILE,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  THREAD_FIXTURES,
  type Call,
  type Handler,
} from "../../app/testing";
import { readLastOpenProfileId } from "../../app/recent-models";

/** A second profile with the first one's entries, so the entry in use is in both. */
const WORK: ModelProfile = {
  ...FIXTURE_MODEL_PROFILE,
  id: "01a06d02-7800-7000-8000-000000000002",
  name: "Work",
};

/**
 * Opens the app on a new thread, with two Model Profiles, and waits for all
 * initial queries to settle so any later request is the menu's.
 */
const openDraft = async (
  modelProfiles: readonly ModelProfile[] = [FIXTURE_MODEL_PROFILE, WORK],
  handlers: Readonly<Record<string, Handler>> = {},
) => {
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      accounts: [FIXTURE_ACCOUNT],
      modelProfiles,
    }),
    ...buildThreadHandlers(THREAD_FIXTURES.finished),
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, { path: "/" });
  await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => {
    expect(app.live.isConnected()).toBe(true);
  });
  // Drain reconnect invalidations before measuring menu-only network calls.
  await act(async () => {
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(app.context.queryClient.isFetching()).toBe(0);
  });
  return { calls, ...app };
};

/** Sends the popover of the model menu the `toggle` event of the browser. */
const toggleModelMenu = (newState: "open" | "closed"): void => {
  const popover = document.querySelector<HTMLElement>("[popover][aria-label='Model']")!;
  act(() => {
    fireEvent(popover, Object.assign(new Event("toggle"), { newState }));
  });
};

/** Returns the heads of the accordion and whether each is unfolded. */
const readHeads = (): readonly (readonly [string, string | null])[] =>
  [...document.querySelectorAll<HTMLElement>("button[aria-expanded]")]
    .filter((head) => head.closest("[popover]") !== null)
    .map((head) => [
      head.querySelector(".ac-name")!.textContent,
      head.getAttribute("aria-expanded"),
    ]);

describe("the composer's model menu", () => {
  it("unfolds profiles without network requests, leaves the model alone, and reopens on the last opened profile", async () => {
    const { calls, context } = await openDraft();
    const sent = calls.length;
    const pill = document.querySelector(".pick--model")!;

    toggleModelMenu("open");
    expect(readHeads()).toEqual([
      ["Main", "true"],
      ["Work", "false"],
    ]);

    fireEvent.click(
      within(document.querySelector<HTMLElement>("[popover][aria-label='Model']")!).getByRole(
        "button",
        { name: /^Work/, hidden: true },
      ),
    );
    expect(readHeads()).toEqual([
      ["Main", "false"],
      ["Work", "true"],
    ]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(context.queryClient.isFetching()).toBe(0);
    expect(calls).toHaveLength(sent);
    expect(pill.textContent).toContain("Claude Sonnet 5");
    expect(readLastOpenProfileId(CONTROLLER_URL)).toBe(WORK.id);

    // Closing and reopening starts on the remembered profile.
    toggleModelMenu("closed");
    toggleModelMenu("open");
    expect(readHeads()).toEqual([
      ["Main", "false"],
      ["Work", "true"],
    ]);
  });
});

/** The profile "Main" whose one section announces "Claude Opus 5.6", which arrived on 26 Oct of this year. */
const WITH_NEW_MODEL: ModelProfile = {
  ...FIXTURE_MODEL_PROFILE,
  accounts: FIXTURE_MODEL_PROFILE.accounts.map((section) => ({
    ...section,
    newModels: [
      {
        model: "claude-opus-5-6",
        name: "Claude Opus 5.6",
        firstSeenAt: `${String(new Date().getUTCFullYear())}-10-26T12:00:00.000Z`,
      },
    ],
  })),
};
const MAIN_PATH = `/api/v1/model-profiles/${FIXTURE_MODEL_PROFILE.id}`;

/** Returns the `modelProfile.update` requests among `calls`. */
const readUpdates = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((call) => call.method === "PATCH" && call.path === MAIN_PATH);

describe("the New rows of the composer's model menu", () => {
  it("draws the row first in its lane, and Add saves one entry and leaves the menu open", async () => {
    let stored = WITH_NEW_MODEL;
    const { calls } = await openDraft([WITH_NEW_MODEL], {
      [`PATCH ${MAIN_PATH}`]: (call) => {
        const input = call.body as ModelProfileUpdateInput;
        stored = {
          ...stored,
          revision: stored.revision + 1,
          accounts: stored.accounts.map((section) => ({ ...section, newModels: [] })),
        };
        expect(input.expectedRevision).toBe(WITH_NEW_MODEL.revision);
        return { body: stored };
      },
    });
    toggleModelMenu("open");

    const lane = document.querySelector<HTMLElement>(".line--new")!.closest(".pop-sec")!;
    expect(lane.children[1]!.textContent).toBe("NewClaude Opus 5.6 · arrived 26 OctAdd");
    expect(lane.children[2]!.textContent).toContain("Claude Sonnet 5");

    fireEvent.click(screen.getByRole("button", { name: "Add Claude Opus 5.6", hidden: true }));

    await waitFor(() => {
      expect(document.querySelector(".line--new")).toBeNull();
    });
    const updates = readUpdates(calls);
    expect(updates).toHaveLength(1);
    const sent = updates[0]!.body as ModelProfileUpdateInput;
    expect(sent.accounts[0]!.entries!.filter((entry) => entry.model === "claude-opus-5-6")).toEqual(
      [{ providerAccountId: FIXTURE_ACCOUNT.id, model: "claude-opus-5-6", harnessId: null }],
    );
    expect(sent.dismissedNewModels).toEqual([]);
    expect(readHeads()).toEqual([]);
    expect(document.querySelector(".pick--model")!.textContent).toContain("Claude Sonnet 5");
  });

  it("shows a refusal under the lane and keeps the row, then dismisses with Not now", async () => {
    let refuse = true;
    const { calls } = await openDraft([WITH_NEW_MODEL], {
      [`PATCH ${MAIN_PATH}`]: (call) => {
        if (refuse) {
          return {
            status: 400,
            body: buildErrorBody("validation", "claude-code does not list Claude Opus 5.6."),
          };
        }
        const input = call.body as ModelProfileUpdateInput;
        return {
          body: {
            ...WITH_NEW_MODEL,
            revision: WITH_NEW_MODEL.revision + 1,
            dismissedNewModels: input.dismissedNewModels,
            accounts: WITH_NEW_MODEL.accounts.map((section) => ({ ...section, newModels: [] })),
          },
        };
      },
    });
    toggleModelMenu("open");

    fireEvent.click(screen.getByRole("button", { name: "Add Claude Opus 5.6", hidden: true }));
    const alert = await screen.findByRole("alert", { hidden: true });
    expect(alert.textContent).toBe(
      "The change was not saved. claude-code does not list Claude Opus 5.6.",
    );
    expect(alert.closest(".pop-sec")).toBe(
      document.querySelector(".line--new")!.closest(".pop-sec"),
    );

    refuse = false;
    fireEvent.click(screen.getByRole("button", { name: "Not now: Claude Opus 5.6", hidden: true }));
    await waitFor(() => {
      expect(document.querySelector(".line--new")).toBeNull();
    });
    const updates = readUpdates(calls);
    expect(updates).toHaveLength(2);
    expect((updates[1]!.body as ModelProfileUpdateInput).dismissedNewModels).toEqual([
      { providerAccountId: FIXTURE_ACCOUNT.id, model: "claude-opus-5-6" },
    ]);
  });
});
