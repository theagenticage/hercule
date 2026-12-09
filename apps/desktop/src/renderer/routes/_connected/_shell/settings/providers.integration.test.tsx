/**
 * Tests Settings > Providers: one card per Provider Account with its mark,
 * name, identity lines and where it works, the reads the section makes as it
 * opens, the account sheet, renaming an account, choosing its default
 * harness, a delete the controller refuses, a delete it accepts, a
 * sign-in started from a machine's row, and the usage, expiry and failure of
 * an account with the buttons that fix them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describeAccountUsage, queryKeys } from "@hercule/client-core";
import { HARNESSES, PROVIDERS } from "@hercule/client-core/testing";
import type { ProviderAccount, Runner } from "@hercule/contract";
import { forgetLastSettingsSection } from "../../../../app/last-settings-section";
import {
  buildErrorBody,
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  type Handler,
} from "../../../../app/testing";

// Wraps the usage reading, which a card makes each time it draws, so a test can
// count how many cards draw.
vi.mock("@hercule/client-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hercule/client-core")>();
  return { ...actual, describeAccountUsage: vi.fn(actual.describeAccountUsage) };
});

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

// The sidebar's thread list draws only the rows that fit its height.
beforeEach(() => {
  stubElementSize(272, 800);
});

// The section opened last is kept in memory for as long as the app runs,
// which in a test file is every test.
afterEach(forgetLastSettingsSection);

const [MOSS_RECORD] = SIDEBAR_FIXTURE.runners;

/** moss, online, with Claude Code installed and its adapter in the runner's build. */
const MOSS: Runner = {
  ...MOSS_RECORD!,
  facts: {
    os: "darwin",
    arch: "arm64",
    totalMemoryBytes: 64 * 1024 ** 3,
    docker: true,
    toolchains: [],
    harnesses: [{ name: "claude", present: true, path: "/opt/homebrew/bin/claude" }],
    adapters: ["claude-code/claude-code"],
    identityPort: 4939,
  },
};
/** atlas, online, with the adapters but no harness installed. */
const ATLAS: Runner = {
  ...MOSS,
  id: "01a06d02-beff-7037-9f5b-0000000000a1",
  name: "atlas",
  facts: { ...MOSS.facts!, harnesses: [{ name: "claude", present: false }] },
};
/** A machine the user retired. */
const OLD_BOX: Runner = {
  ...MOSS,
  id: "01a06d02-beff-7037-9f5b-0000000000b2",
  name: "old-box",
  lifecycle: "retired",
};

/** Anthropic · personal: signed in on moss as rogier@example.com, Claude Max. */
const PERSONAL: ProviderAccount = { ...FIXTURE_ACCOUNT, label: "personal" };
/** A second Anthropic account, signed in nowhere. */
const WORK: ProviderAccount = {
  ...PERSONAL,
  id: "01a06d02-8000-7000-8000-000000000002",
  label: "work",
  identity: null,
  planLabel: null,
  snapshots: [],
  readiness: [],
};
/** Z.ai, an API key every machine uses. */
const ZAI: ProviderAccount = {
  id: "01a06d02-8000-7000-8000-000000000003",
  providerId: "zai/zai",
  kind: "api-key",
  label: null,
  identity: null,
  planLabel: null,
  defaultHarnessId: "pi/pi",
  expiresAt: null,
  usage: [],
  failure: null,
  snapshots: [],
  modelCount: 0,
  catalogReadAt: null,
  catalogError: null,
  readiness: [],
  createdAt: PERSONAL.createdAt,
  updatedAt: PERSONAL.updatedAt,
};

const accountPath = (account: ProviderAccount): string => `/api/v1/provider-accounts/${account.id}`;

/**
 * Opens Settings > Providers with `accounts` on the machines `runners`, and
 * `handlers` on top. A handler for `GET /api/v1/provider-accounts` answers
 * every read of the accounts, so a test can change what the controller holds.
 */
const openProviders = async ({
  accounts = [PERSONAL, WORK, ZAI],
  runners = [MOSS, ATLAS, OLD_BOX],
  handlers = {},
}: {
  readonly accounts?: ReadonlyArray<ProviderAccount>;
  readonly runners?: ReadonlyArray<Runner>;
  readonly handlers?: Readonly<Record<string, Handler>>;
} = {}) => {
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, runners: [...runners], accounts: [...accounts] }),
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, { path: "/settings/providers" });
  await screen.findByRole("heading", { level: 1, name: "Providers" });
  return { calls, ...app };
};

/** Returns the card of the account named `name`, such as "Anthropic · work". */
const getCard = (name: string): HTMLElement =>
  screen.getByRole("button", { name: new RegExp(`^${name}`) });

/** Opens the sheet of the account named `name` and returns it. */
const openSheet = async (name: string): Promise<HTMLElement> => {
  await userEvent.click(getCard(name));
  return screen.findByRole("dialog", { name });
};

describe("Settings > Providers", () => {
  it("lists accounts with reach, sends no extra requests, and opens subscription vs API-key sheets", async () => {
    const { calls } = await openProviders();

    const cards = [...document.querySelectorAll<HTMLElement>(".pa-card")];
    expect(cards.map((card) => card.querySelector("b")!.textContent)).toEqual([
      "Anthropic · personal",
      "Anthropic · work",
      "Z.ai",
    ]);
    const reach = (card: HTMLElement) => card.querySelector('.pa-card-last > [role="img"]');
    expect(reach(cards[0]!)?.getAttribute("aria-label")).toBe(
      "Ready on 1 of 2 machines. moss: ready · atlas: not ready",
    );
    expect(reach(cards[2]!)?.getAttribute("aria-label")).toBe(
      "Shared credential: works on every machine",
    );

    // Shell reads each once, and opening a sheet sends no mutations.
    for (const path of [
      "/api/v1/provider-accounts",
      "/api/v1/providers",
      "/api/v1/harnesses",
      "/api/v1/runners",
      "/api/v1/plugins",
    ]) {
      expect(calls.filter((call) => call.method === "GET" && call.path === path).length, path).toBe(
        1,
      );
    }

    // Subscription sheet lists non-retired machines; Done closes it.
    const personalSheet = await openSheet("Anthropic · personal");
    expect(
      [...personalSheet.querySelectorAll(".pa-machine")].map((row) => row.textContent),
    ).toEqual(["mossrogier@example.com", "atlasClaude Code is not installedInstall"]);
    expect(within(personalSheet).queryByRole("heading", { name: "Usage" })).toBeNull();
    expect(within(personalSheet).queryByRole("heading", { name: "Credential" })).toBeNull();
    await userEvent.click(within(personalSheet).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // API-key sheet has no Machines section.
    const zaiSheet = await openSheet("Z.ai");
    expect(within(zaiSheet).queryByRole("heading", { name: "Machines" })).toBeNull();
    expect(
      calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/auth/ws-ticket")),
    ).toEqual([]);
  });

  it("shows empty state when there are no accounts", async () => {
    await openProviders({ accounts: [] });

    expect(screen.getByText("No accounts yet. Add one to give your agents models.")).toBeTruthy();
    expect(document.querySelector(".pa-card")).toBeNull();
  });

  it("renames an account, clears its label, and reverts on controller conflict", async () => {
    let stored: ProviderAccount[] = [PERSONAL, ZAI];
    let refuse = false;
    const { calls } = await openProviders({
      handlers: {
        "GET /api/v1/provider-accounts": () => ({ body: stored }),
        [`PATCH ${accountPath(PERSONAL)}`]: (call) => {
          if (refuse) {
            return {
              status: 409,
              body: buildErrorBody(
                "conflict",
                "You have another Anthropic account, so this one needs a name.",
              ),
            };
          }
          const { label } = call.body as { label: string | null };
          stored = stored.map((each) => (each.id === PERSONAL.id ? { ...each, label } : each));
          return { body: stored[0] };
        },
      },
    });
    const sheet = await openSheet("Anthropic · personal");
    const field = within(sheet).getByRole<HTMLInputElement>("textbox", { name: "Name" });

    // Rename trims whitespace and updates heading + card.
    await userEvent.clear(field);
    await userEvent.type(field, "  home  ");
    await userEvent.tab();
    await waitFor(() => {
      expect(within(sheet).getByRole("heading", { level: 2 }).textContent).toBe("Anthropic · home");
    });
    expect(getCard("Anthropic · home")).toBeTruthy();

    // Refusal reverts field to saved value and displays alert.
    refuse = true;
    await userEvent.clear(field);
    await userEvent.tab();
    expect((await within(sheet).findByRole("alert")).textContent).toBe(
      "Could not save: You have another Anthropic account, so this one needs a name.",
    );
    await waitFor(() => {
      expect(field.value).toBe("home");
    });

    // Clearing the label sends null when accepted.
    refuse = false;
    await userEvent.clear(field);
    await userEvent.tab();
    await waitFor(() => {
      expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
        { label: "home" },
        { label: null },
        { label: null },
      ]);
    });
  });

  it("shows controller refusal on delete and deletes after confirmation", async () => {
    let stored: ProviderAccount[] = [PERSONAL, WORK];
    let refuse = true;
    const message = "An assistant, Ada, runs on this account. Change it first.";
    const { calls } = await openProviders({
      handlers: {
        "GET /api/v1/provider-accounts": () => ({ body: stored }),
        [`DELETE ${accountPath(WORK)}`]: () => {
          if (refuse) {
            refuse = false;
            return { status: 409, body: buildErrorBody("invalid_state", message) };
          }
          stored = stored.filter((each) => each.id !== WORK.id);
          return { body: {} };
        },
      },
    });
    const sheet = await openSheet("Anthropic · work");

    // Refused delete shows alert with only Cancel; sheet remains open.
    await userEvent.click(within(sheet).getByRole("button", { name: "Delete…" }));
    let confirmation = await screen.findByRole("dialog", { name: "Delete Anthropic · work?" });
    await userEvent.click(within(confirmation).getByRole("button", { name: "Delete" }));
    expect((await within(confirmation).findByRole("alert")).textContent).toBe(message);
    expect(
      within(confirmation)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Cancel"]);
    await userEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Delete Anthropic · work?" })).toBeNull();
    });

    // Accepted delete closes both dialogs and removes the card.
    await userEvent.click(within(sheet).getByRole("button", { name: "Delete…" }));
    confirmation = await screen.findByRole("dialog", { name: "Delete Anthropic · work?" });
    await userEvent.click(within(confirmation).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /^Anthropic · work/ })).toBeNull();
    });
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([
      accountPath(WORK),
      accountPath(WORK),
    ]);
  });

  it("starts sign-in on a ready machine and installs a missing harness on another", async () => {
    const { calls } = await openProviders({
      handlers: {
        [`POST ${accountPath(WORK)}/sign-in`]: {
          body: { url: "https://claude.ai/oauth/authorize?code=1" },
        },
        [`POST /api/v1/runners/${ATLAS.id}/install-harness`]: { body: {} },
      },
    });
    const sheet = await openSheet("Anthropic · work");

    // atlas lacks Claude Code, so Install triggers harness installation.
    await userEvent.click(within(sheet).getByRole("button", { name: "Install" }));
    await waitFor(() => {
      expect(
        calls
          .filter((call) => call.path.endsWith("/install-harness"))
          .map((call) => [call.path, call.body]),
      ).toEqual([
        [`/api/v1/runners/${ATLAS.id}/install-harness`, { harnessId: WORK.defaultHarnessId }],
      ]);
    });

    // moss has Claude Code, so only moss offers Sign in.
    expect(within(sheet).getAllByRole("button", { name: "Sign in" })).toHaveLength(1);
    await userEvent.click(within(sheet).getByRole("button", { name: "Sign in" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Sign in to Anthropic · work on moss",
    });
    expect(await within(dialog).findByRole("textbox", { name: "Code" })).toBeTruthy();
    expect(
      calls
        .filter((call) => call.method === "POST" && call.path.endsWith("/sign-in"))
        .map((call) => call.body),
    ).toEqual([{ runnerId: MOSS.id }]);
  });

  describe("choosing the default harness", () => {
    /** moss also has pi, and Anthropic lets its subscription run in pi. */
    const withPi = (): Readonly<Record<string, Handler>> => ({
      "GET /api/v1/providers": {
        body: PROVIDERS.map((provider) =>
          provider.id === "anthropic/anthropic"
            ? {
                ...provider,
                kinds: provider.kinds.map((kind) => ({
                  ...kind,
                  harnesses: ["claude-code/claude-code", "pi/pi"],
                })),
              }
            : provider,
        ),
      },
      "GET /api/v1/harnesses": {
        body: HARNESSES.map((harness) =>
          harness.id === "pi/pi"
            ? {
                ...harness,
                runs: [
                  ...harness.runs,
                  {
                    providerId: "anthropic/anthropic",
                    kinds: [
                      { kind: "subscription-per-machine", modelArgument: "anthropic/{model}" },
                    ],
                    models: "own-list",
                  },
                ],
              }
            : harness,
        ),
      },
    });
    const MOSS_WITH_PI: Runner = {
      ...MOSS,
      facts: {
        ...MOSS.facts!,
        harnesses: [...MOSS.facts!.harnesses, { name: "pi", present: true, path: "/bin/pi" }],
      },
    };

    it("disables incompatible harnesses with reasons and saves a valid default harness", async () => {
      let stored: ProviderAccount[] = [PERSONAL, ZAI];
      const { calls } = await openProviders({
        accounts: stored,
        runners: [MOSS_WITH_PI],
        handlers: {
          ...withPi(),
          "GET /api/v1/provider-accounts": () => ({ body: stored }),
          [`PATCH ${accountPath(PERSONAL)}`]: (call) => {
            const { defaultHarnessId } = call.body as { defaultHarnessId: string };
            stored = stored.map((each) =>
              each.id === PERSONAL.id ? { ...each, defaultHarnessId } : each,
            );
            return { body: stored[0] };
          },
        },
      });

      const zaiSheet = await openSheet("Z.ai");
      const zaiGroup = within(zaiSheet).getByRole("radiogroup", { name: "Default harness" });
      expect(
        within(zaiGroup).getByRole<HTMLInputElement>("radio", { name: "Claude Code" }).disabled,
      ).toBe(true);
      expect(zaiGroup.textContent).toContain("Z.ai allows an API key only in pi");
      await userEvent.click(within(zaiSheet).getByRole("button", { name: "Done" }));

      const sheet = await openSheet("Anthropic · personal");
      const pi = within(sheet).getByRole<HTMLInputElement>("radio", { name: "pi" });
      expect(pi.disabled).toBe(false);
      await userEvent.click(pi);
      await waitFor(() => {
        expect(pi.checked).toBe(true);
      });
      expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
        { defaultHarnessId: "pi/pi" },
      ]);
    });

    it("shows the controller's message when it refuses the harness, and keeps the old one", async () => {
      await openProviders({
        runners: [MOSS_WITH_PI],
        handlers: {
          ...withPi(),
          [`PATCH ${accountPath(PERSONAL)}`]: {
            status: 400,
            body: buildErrorBody("validation", "pi cannot run this account: no machine has it."),
          },
        },
      });
      const sheet = await openSheet("Anthropic · personal");

      await userEvent.click(within(sheet).getByRole("radio", { name: "pi" }));

      expect((await within(sheet).findByRole("alert")).textContent).toContain(
        "pi cannot run this account: no machine has it.",
      );
      await waitFor(() => {
        expect(
          within(sheet).getByRole<HTMLInputElement>("radio", { name: "Claude Code" }).checked,
        ).toBe(true);
      });
    });
  });

  describe("usage and expiry", () => {
    const NOW = new Date("2026-10-31T10:50:00.000Z");
    const TAKEN_AT = "2026-10-31T10:42:00.000Z";
    const DAY = 24 * 60 * 60 * 1000;
    const inDays = (days: number): string => new Date(NOW.getTime() + days * DAY).toISOString();

    beforeEach(() => {
      vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const reading = (
      window: "five-hour" | "weekly" | "monthly",
      fields: { usedPercent: number; hit?: boolean },
    ): ProviderAccount["usage"][number] => ({
      kind: "window",
      window,
      usedPercent: fields.usedPercent,
      resetsAt: "2026-11-02T09:00:00.000Z",
      hit: fields.hit ?? false,
      takenAt: TAKEN_AT,
      source: "session",
    });
    /** Anthropic's three kinds, with the token that lasts a year added to its subscription. */
    const withTokenKind = (): Readonly<Record<string, Handler>> => ({
      "GET /api/v1/providers": {
        body: PROVIDERS.map((provider) =>
          provider.id === "anthropic/anthropic"
            ? {
                ...provider,
                kinds: [
                  ...provider.kinds,
                  {
                    id: "subscription-token",
                    title: "Claude subscription, every machine",
                    description: "A token that lasts a year.",
                    setup: [{ kind: "harness-login", method: "create-token" }],
                    harnesses: ["claude-code/claude-code"],
                  },
                ],
              }
            : provider,
        ),
      },
      "GET /api/v1/controller": {
        body: {
          id: "01a06d02-7800-7000-8000-000000000001",
          publicKey: "controller-key",
          version: "0.4.2",
          defaultRunnerId: null,
          localRunnerId: MOSS.id,
          textGeneration: { model: null, lastFailure: null, unavailableReason: null },
        },
      },
    });
    /** A Claude subscription token that expires in `days` days. */
    const tokenAccount = (days: number): ProviderAccount => ({
      ...PERSONAL,
      id: "01a06d02-8000-7000-8000-000000000004",
      label: "token",
      kind: "subscription-token",
      expiresAt: inDays(days),
    });
    const cardOf = (name: string): HTMLElement => getCard(name).closest<HTMLElement>(".pa-card")!;

    it("draws usage windows, hit state, credits, and sheet Usage section", async () => {
      await openProviders({
        accounts: [
          {
            ...PERSONAL,
            usage: [
              reading("five-hour", { usedPercent: 85 }),
              reading("weekly", { usedPercent: 100, hit: true }),
            ],
          },
          {
            ...ZAI,
            usage: [
              { kind: "credit", remaining: 1240, limit: 2000, takenAt: TAKEN_AT, source: "read" },
            ],
          },
          WORK,
        ],
      });

      const personalCard = cardOf("Anthropic · personal");
      expect(
        [...personalCard.querySelectorAll(".pa-gauge-row")].map((row) => row.textContent),
      ).toEqual(["85%5-hour", "HitWeekly"]);
      expect(cardOf("Z.ai").querySelector(".pa-gauge-row")!.textContent).toBe(
        "1,240of 2,000 credits left",
      );
      expect(cardOf("Anthropic · work").querySelector(".pa-gauge")).toBeNull();

      const sheet = await openSheet("Anthropic · personal");
      const rows = [...sheet.querySelectorAll(".pa-use-row")].map((row) => row.textContent);
      expect(rows[0]).toMatch(/^5-hour85%resets /);
      expect(rows[1]).toMatch(/^WeeklyHitresets /);
    });

    it("draws again only the card whose account changed when the accounts are read again", async () => {
      let stored: ProviderAccount[] = [
        { ...PERSONAL, usage: [reading("five-hour", { usedPercent: 40 })] },
        ZAI,
      ];
      const { context } = await openProviders({
        accounts: stored,
        handlers: { "GET /api/v1/provider-accounts": () => ({ body: stored }) },
      });
      vi.mocked(describeAccountUsage).mockClear();

      stored = [{ ...stored[0]!, usage: [reading("five-hour", { usedPercent: 90 })] }, stored[1]!];
      await context.queryClient.invalidateQueries({ queryKey: queryKeys.providerAccounts() });

      await waitFor(() => {
        expect(cardOf("Anthropic · personal").querySelector(".pa-gauge-row")!.textContent).toBe(
          "90%5-hour",
        );
      });
      expect(vi.mocked(describeAccountUsage)).toHaveBeenCalledTimes(1);
    });

    it("replaces a refused key from card or sheet, locks while checking, and unlocks Esc on refusal", async () => {
      const refused: ProviderAccount = {
        ...ZAI,
        usage: [reading("monthly", { usedPercent: 10 })],
        failure: { message: "401 Unauthorized", failedAt: "2026-10-31T09:14:00.000Z" },
      };
      let attempt = 0;
      let answerSecond: () => void = () => undefined;
      const { calls } = await openProviders({
        accounts: [refused],
        handlers: {
          [`PATCH ${accountPath(ZAI)}`]: () => {
            if (++attempt === 1) {
              return { status: 400, body: buildErrorBody("validation", "The key was refused.") };
            }
            return new Promise((resolve) => {
              answerSecond = () => resolve({ body: { ...ZAI } });
            });
          },
        },
      });

      // Sheet shows Credential section with failure and Replace key button.
      const sheet = await openSheet("Z.ai");
      const credential = within(sheet).getByRole("heading", { name: "Credential" }).parentElement!;
      expect(credential.textContent).toContain("401 Unauthorized");
      await userEvent.click(within(credential).getByRole("button", { name: "Replace key" }));
      let dialog = await screen.findByRole("dialog", { name: "Replace the key of Z.ai" });

      // Refused key shows error and re-enables Esc.
      await userEvent.type(within(dialog).getByLabelText("API key"), "bad");
      await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await within(dialog).findByText("The key was refused.");
      expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(true);
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "Replace the key of Z.ai" })).toBeNull();
      });

      // Card's Replace key locks dialog while checking and trims + saves on success.
      const card = cardOf("Z.ai");
      expect(card.querySelector(".pa-gauge")).toBeNull();
      await userEvent.click(within(card).getByRole("button", { name: "Replace key" }));
      dialog = await screen.findByRole("dialog", { name: "Replace the key of Z.ai" });
      await userEvent.type(within(dialog).getByLabelText("API key"), "  zai-new-key  ");
      await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));

      await within(dialog).findByRole("button", { name: "Checking the key…" });
      expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
      answerSecond();
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
        { credentials: { apiKey: "bad" } },
        { credentials: { apiKey: "zai-new-key" } },
      ]);
    });

    it("shows expiring, expired, and fresh tokens plus signed-out accounts with their recovery actions", async () => {
      const expiring = tokenAccount(12);
      const expired: ProviderAccount = {
        ...tokenAccount(-3),
        id: "01a06d02-8000-7000-8000-000000000006",
        label: "expired",
      };
      const fresh: ProviderAccount = {
        ...tokenAccount(300),
        id: "01a06d02-8000-7000-8000-000000000005",
        label: "fresh",
      };
      const { calls } = await openProviders({
        accounts: [expiring, expired, fresh, WORK],
        handlers: {
          ...withTokenKind(),
          [`POST ${accountPath(expiring)}/sign-in`]: {
            body: { url: "https://claude.ai/oauth/authorize?code=1" },
          },
        },
      });

      expect(cardOf("Anthropic · token").querySelector(".pa-card-state")!.textContent).toBe(
        "Expires in 12 dayson 12 Nov",
      );
      expect(cardOf("Anthropic · expired").querySelector(".pa-card-state")!.textContent).toBe(
        "Expiredon 28 Oct",
      );
      expect(
        within(cardOf("Anthropic · fresh")).queryByRole("button", { name: "Make a new token" }),
      ).toBeNull();

      // Signed-out per-machine account's Sign in opens its sheet.
      await userEvent.click(
        within(cardOf("Anthropic · work")).getByRole("button", { name: "Sign in" }),
      );
      const workSheet = await screen.findByRole("dialog", { name: "Anthropic · work" });
      expect(within(workSheet).getByRole("heading", { name: "Machines" })).toBeTruthy();
      await userEvent.click(within(workSheet).getByRole("button", { name: "Done" }));

      // Expiring token's Make a new token starts token sign-in on local runner.
      await userEvent.click(
        within(cardOf("Anthropic · token")).getByRole("button", { name: "Make a new token" }),
      );
      const dialog = await screen.findByRole("dialog", {
        name: "Sign in to Anthropic · token on moss",
      });
      expect(await within(dialog).findByRole("textbox", { name: "Code" })).toBeTruthy();
      expect(
        calls
          .filter((call) => call.method === "POST" && call.path.endsWith("/sign-in"))
          .map((call) => call.body),
      ).toEqual([{ runnerId: MOSS.id }]);
    });
  });
});
