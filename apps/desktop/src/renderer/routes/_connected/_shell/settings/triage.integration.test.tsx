/**
 * Tests Settings > Triage: what it runs on and reads, shown before Set up and
 * Run now; setting up, which leaves the schedule off; the switches, which
 * save as they are pressed; and the last run with its decisions.
 */
import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildPlugin } from "@hercule/client-core/mcp-servers/testing";
import { ANTHROPIC_IDENTITY, buildProviderAccount } from "@hercule/client-core/testing";
import type { SettingsState, Triage, TriageUpdateInput } from "@hercule/contract";
import { forgetLastSettingsSection } from "../../../../app/last-settings-section";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_GITHUB_CONNECTION,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  type Call,
} from "../../../../app/testing";

afterEach(forgetLastSettingsSection);

const ACCOUNT = buildProviderAccount({
  ...ANTHROPIC_IDENTITY,
  id: "01a26840-0000-7000-8000-0000000000d1",
  label: "work",
});
const SENTRY = {
  ...FIXTURE_GITHUB_CONNECTION,
  id: "01a26840-0000-7000-8000-0000000000c2",
  type: "sentry/sentry",
  label: "webshop",
};

const SET_UP: Extract<Triage, { readonly state: "set-up" }> = {
  state: "set-up",
  workflowId: "01a26840-0000-7000-8000-0000000000a1",
  agentId: "01a26840-0000-7000-8000-0000000000a2",
  profileId: "01a26840-0000-7000-8000-0000000000a3",
  providerAccountId: ACCOUNT.id,
  harnessId: null,
  model: "claude-opus-5-5",
  enabled: false,
  schedule: "0 8-18/2 * * 1-5",
  playbook: "Never link a customer's ticket to a pull request.",
  linking: true,
  instructionsCurrent: true,
};

/** Opens the section with `triage` stored, answering each write as the controller does. */
const openSection = async (triage: Triage, user: SettingsState["user"]) => {
  let stored = triage;
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      accounts: [ACCOUNT],
      plugins: [buildPlugin("github", "GitHub"), buildPlugin("sentry", "Sentry")],
    }),
    "GET /api/v1/settings": { body: { controller: {}, user } },
    "GET /api/v1/connections": { body: { items: [FIXTURE_GITHUB_CONNECTION, SENTRY] } },
    "GET /api/v1/triage": () => ({ body: stored }),
    "POST /api/v1/triage/set-up": () => {
      stored = SET_UP;
      return { body: stored };
    },
    "PATCH /api/v1/triage": (call) => {
      stored = { ...SET_UP, ...(call.body as TriageUpdateInput) };
      return { body: stored };
    },
    "POST /api/v1/runs/start": { body: { runId: "01a26840-0000-7000-8000-0000000000b1" } },
  });
  await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
    path: "/settings/triage",
  });
  await screen.findByRole("heading", { level: 1, name: "Triage" });
  return calls;
};

const listWrites = (calls: readonly Call[]): unknown[] =>
  calls
    .filter(
      (call) =>
        (call.method !== "GET" && call.path.startsWith("/api/v1/triage")) ||
        call.path === "/api/v1/runs/start",
    )
    .map((call) => [call.method, call.path, call.body]);

const readSection = (name: string): HTMLElement => screen.getByRole("region", { name });

describe("Settings > Triage", () => {
  it("shows the account, model and every account it reads before Set up, which leaves the schedule off", async () => {
    const calls = await openSection(
      { state: "not-set-up" },
      { "thread.providerAccountId": ACCOUNT.id, "thread.model": "claude-opus-5-5" },
    );

    const uses = readSection("What triage uses");
    expect(within(uses).getByText("Anthropic · work")).toBeDefined();
    expect(within(uses).getByText("claude-opus-5-5")).toBeDefined();
    expect(
      within(uses).getByText(
        `Everything in your Inbox from GitHub · ${FIXTURE_GITHUB_CONNECTION.label} and Sentry · webshop. It may link things across them.`,
      ),
    ).toBeDefined();
    // Nothing that starts a run is drawn before it is set up.
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Set up" }));

    const runs = await screen.findByRole("region", { name: "Triage runs" });
    expect(
      within(runs).getByRole("switch", { name: "Run on a schedule" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(within(runs).getByText(/Every 2 hours from 08:00 to 18:00, weekdays/)).toBeDefined();
    expect(within(readSection("Last run")).getByText("No run yet")).toBeDefined();
    expect(listWrites(calls)).toEqual([["POST", "/api/v1/triage/set-up", undefined]]);
  });

  it("cannot be set up while no account is chosen for new Threads, and says where to choose one", async () => {
    await openSection({ state: "not-set-up" }, {});

    expect(
      within(readSection("What triage uses")).getByText("No account chosen for new Threads"),
    ).toBeDefined();
    const setUp = screen.getByRole("button", { name: "Set up" });
    expect(setUp).toHaveProperty("disabled", true);
    expect(
      screen.getByText(/Choose an account for new Threads in Settings > Providers first/),
    ).toBeDefined();
  });

  it("saves each switch as it is pressed, starts a run, and lists the last run's decisions", async () => {
    const calls = await openSection(
      {
        ...SET_UP,
        lastRun: {
          runId: "01a26840-0000-7000-8000-0000000000b0",
          status: "completed",
          createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          record: {
            summary: "Judged 3 changes and linked one pair.",
            judgedUpTo: null,
            decisions: [
              {
                move: "linked",
                refs: ["github:northwind/shop#6244", "sentry:northwind/SHOP-1F"],
                reason: "The pull request fixes the error the Sentry issue reports.",
              },
            ],
          },
        },
      },
      { "thread.providerAccountId": ACCOUNT.id },
    );

    const lastRun = readSection("Last run");
    expect(within(lastRun).getByText("Ran 2 hours ago")).toBeDefined();
    expect(within(lastRun).getByText("Judged 3 changes and linked one pair.")).toBeDefined();
    expect(
      within(lastRun).getByText("github:northwind/shop#6244 · sentry:northwind/SHOP-1F"),
    ).toBeDefined();
    expect(
      within(lastRun).getByText("The pull request fixes the error the Sentry issue reports."),
    ).toBeDefined();

    const runs = readSection("Triage runs");
    await userEvent.click(within(runs).getByRole("switch", { name: "Link things" }));
    await userEvent.click(within(runs).getByRole("switch", { name: "Run on a schedule" }));
    await userEvent.click(within(lastRun).getByRole("button", { name: "Run now" }));

    await waitFor(() => {
      expect(listWrites(calls)).toEqual([
        ["PATCH", "/api/v1/triage", { linking: false }],
        ["PATCH", "/api/v1/triage", { enabled: true }],
        ["POST", "/api/v1/runs/start", { workflowId: SET_UP.workflowId }],
      ]);
    });
    expect(
      within(runs).getByRole("switch", { name: "Run on a schedule" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("offers to set up again when its records changed, and keeps the Playbook out of sight until then", async () => {
    await openSection(
      { state: "changed", workflowId: SET_UP.workflowId },
      { "thread.providerAccountId": ACCOUNT.id },
    );

    expect(
      within(readSection("Triage changed")).getByRole("button", { name: "Set up again" }),
    ).toBeDefined();
    expect(screen.queryByRole("region", { name: "Playbook" })).toBeNull();
  });
});
