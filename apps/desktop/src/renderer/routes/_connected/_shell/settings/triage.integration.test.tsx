/**
 * Tests Settings > Triage: what it runs on, reads and is held back by, shown
 * before Set up and Run now; setting up on what a new Thread starts on, which
 * leaves the schedule off; the switches, which save as they are pressed; the
 * last run with its decisions; and what setting up again makes anew.
 */
import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildPlugin } from "@hercule/client-core/mcp-servers/testing";
import {
  ANTHROPIC_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
} from "@hercule/client-core/testing";
import type { Agent, SettingsState, Triage, TriageUpdateInput } from "@hercule/contract";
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

const IDENTITY = { ...ANTHROPIC_IDENTITY, id: ACCOUNT.id };

/** The Model Profile of a fresh install: its default entry is Sonnet on the account. */
const MAIN = buildModelProfile(
  [buildProfileSection(IDENTITY, [buildProfileEntry(IDENTITY, "claude-sonnet-5-5")])],
  {
    id: "01a26840-0000-7000-8000-0000000000e1",
    defaultEntry: { providerAccountId: ACCOUNT.id, model: "claude-sonnet-5-5", harnessId: null },
  },
);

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
  timezone: null,
  playbook: "Never link a customer's ticket to a pull request.",
  linking: true,
  instructionsCurrent: true,
  missingDisallowedTools: [],
  extraGrants: [],
};

/** The Agent setting up made, whose harness `unenforced` says ignores its tool limits or not. */
const buildTriageAgent = (unenforced: Agent["unenforced"]): Agent => ({
  id: SET_UP.agentId,
  name: "Triage",
  systemPrompt: SET_UP.playbook,
  providerAccountId: ACCOUNT.id,
  harnessId: null,
  permissionProfileId: SET_UP.profileId,
  accessMode: "auto",
  model: { model: "claude-opus-5-5", options: {} },
  disallowedTools: ["edit", "write", "web-search", "web-fetch"],
  unenforced,
  createdAt: "2026-12-12T08:00:00.000Z",
  updatedAt: "2026-12-12T08:00:00.000Z",
});

/** Opens the section with `triage` stored, answering each write as the controller does. */
const openSection = async (
  triage: Triage,
  user: SettingsState["user"],
  records: {
    readonly accounts?: readonly (typeof ACCOUNT)[];
    readonly agents?: readonly Agent[];
  } = {},
) => {
  let stored = triage;
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      accounts: records.accounts ?? [ACCOUNT],
      modelProfiles: [MAIN],
      plugins: [buildPlugin("github", "GitHub"), buildPlugin("sentry", "Sentry")],
    }),
    "GET /api/v1/agents": { body: { items: records.agents ?? [] } },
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
  it("shows what a new Thread starts on, every account it reads and what holds it back before Set up, which makes it on those and leaves the schedule off", async () => {
    // A fresh install: no thread setting is stored, and the Model Profile's default applies.
    const calls = await openSection({ state: "not-set-up" }, {});

    const uses = readSection("What triage uses");
    expect(within(uses).getByText("Anthropic · work")).toBeDefined();
    expect(within(uses).getByText("claude-sonnet-5-5")).toBeDefined();
    expect(
      within(uses).getByText(
        `Everything in your Inbox from GitHub · ${FIXTURE_GITHUB_CONNECTION.label} and Sentry · webshop, and from any account you connect later. It may link things across them.`,
      ),
    ).toBeDefined();
    const holds = readSection("What holds triage back");
    expect(within(holds).getByRole("generic", { name: "Hercule grants" }).textContent).toBe(
      "Enforced",
    );
    expect(within(holds).getByRole("generic", { name: "Tools" }).textContent).toBe("Enforced");
    expect(within(holds).getByText(/Claude Code enforces this/)).toBeDefined();
    expect(within(holds).getByRole("generic", { name: "Shell" }).textContent).toBe("Not enforced");
    expect(within(holds).getByText(/stop it using logins like gh on the runner/)).toBeDefined();
    // Nothing that starts a run is drawn before it is set up.
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Set up" }));

    const runs = await screen.findByRole("region", { name: "Triage runs" });
    expect(
      within(runs).getByRole("switch", { name: "Run on a schedule" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(within(runs).getByText(/Every 2 hours from 08:00 to 18:00, weekdays/)).toBeDefined();
    expect(within(readSection("Last run")).getByText("No run yet")).toBeDefined();
    expect(listWrites(calls)).toEqual([
      [
        "POST",
        "/api/v1/triage/set-up",
        {
          providerAccountId: ACCOUNT.id,
          harnessId: ANTHROPIC_IDENTITY.harnessId,
          model: "claude-sonnet-5-5",
        },
      ],
    ]);
  });

  it("cannot be set up while there is no account to run on, and says where to add one", async () => {
    await openSection({ state: "not-set-up" }, {}, { accounts: [] });

    expect(within(readSection("What triage uses")).getByText("No account to run on")).toBeDefined();
    const setUp = screen.getByRole("button", { name: "Set up" });
    expect(setUp).toHaveProperty("disabled", true);
    expect(screen.getByText(/Add a provider account in Settings > Providers first/)).toBeDefined();
  });

  it("saves each switch as it is pressed, starts a run, and lists the last run's decisions by name", async () => {
    const calls = await openSection(
      {
        ...SET_UP,
        lastRun: {
          runId: "01a26840-0000-7000-8000-0000000000b0",
          status: "completed",
          createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          record: {
            summary: "Judged 3 things and linked one pair.",
            judgedThrough: null,
            decisions: [
              {
                move: "linked",
                refs: ["github:pull-request:northwind/shop#6244", "sentry:issue:northwind-1f"],
                reason: "The pull request fixes the error the Sentry issue reports.",
              },
            ],
          },
        },
      },
      {},
      { agents: [buildTriageAgent([])] },
    );

    const lastRun = readSection("Last run");
    expect(within(lastRun).getByText("Ran 2 hours ago")).toBeDefined();
    expect(within(lastRun).getByText("Judged 3 things and linked one pair.")).toBeDefined();
    expect(
      within(lastRun).getByText("GitHub northwind/shop#6244 · Sentry northwind-1f"),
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

  it("says so when the Agent's harness does not enforce its tool limits", async () => {
    await openSection(SET_UP, {}, { agents: [buildTriageAgent(["disallowedTools"])] });

    const holds = readSection("What holds triage back");
    expect(within(holds).getByRole("generic", { name: "Tools" }).textContent).toBe("Not enforced");
    expect(
      within(holds).getByText(/does not enforce that: only its instructions hold it back/),
    ).toBeDefined();
  });

  it("shows what the user changed in its Agent, profile and schedule instead of what setting up made", async () => {
    await openSection(
      {
        ...SET_UP,
        timezone: "Europe/Amsterdam",
        missingDisallowedTools: ["edit"],
        extraGrants: ["task.create"],
      },
      {},
      { agents: [buildTriageAgent([])] },
    );

    const holds = readSection("What holds triage back");
    expect(within(holds).getByRole("generic", { name: "Hercule grants" }).textContent).toBe(
      "Changed",
    );
    expect(within(holds).getByText(/also allows task\.create/)).toBeDefined();
    expect(within(holds).queryByText(/enforces these grants/)).toBeNull();
    expect(within(holds).getByRole("generic", { name: "Tools" }).textContent).toBe("Changed");
    expect(within(holds).getByText(/The Agent can now edit files/)).toBeDefined();
    // A time zone the user wrote on the workflow is named, not "your time zone".
    expect(
      within(readSection("Triage runs")).getByText(/weekdays, in Europe\/Amsterdam\./),
    ).toBeDefined();
  });

  it("names what setting up again makes anew, describes a removed Agent and profile as their replacements, and keeps the Playbook out of sight until then", async () => {
    await openSection(
      { state: "changed", workflowId: SET_UP.workflowId, rebuilds: ["agent", "profile"] },
      {},
    );

    const changed = readSection("Triage changed");
    expect(
      within(changed).getByText(
        /Setting up again makes a new Agent with the starting Playbook and a new permission profile with Link things off, and keeps the rest\. It also turns the schedule off/,
      ),
    ).toBeDefined();
    // What is gone is not described as holding a run back now.
    const holds = readSection("What holds triage back");
    expect(within(holds).getByRole("generic", { name: "Tools" }).textContent).toBe("Missing");
    expect(
      within(holds).getByText(/Its Agent was removed\. Setting up again makes a new one/),
    ).toBeDefined();
    expect(within(holds).getByRole("generic", { name: "Hercule grants" }).textContent).toBe(
      "Missing",
    );
    expect(
      within(holds).getByText(
        /Its permission profile was removed\. Setting up again makes a new one/,
      ),
    ).toBeDefined();
    expect(within(changed).getByRole("button", { name: "Set up again" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Playbook" })).toBeNull();
  });
});
