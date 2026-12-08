/**
 * Tests the first run as the app shows it, through the real router, the
 * entry guard and the stubbed controller:
 *
 * - the welcome with no controller saved, in each state the look for and the
 *   start of Hercule on this Mac can leave it in;
 * - a saved controller that is not set up: the welcome, the remote screen and
 *   the account step;
 * - each step once the user has an account, and All set.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ONBOARDING_STEPS } from "@hercule/client-core";
import {
  GITHUB_CONNECTION_TYPE,
  MIN_PASSWORD_LENGTH,
  type Connection,
  type Project,
  type ProviderAccount,
} from "@hercule/contract";
import type { FirstRunProgress, SetupTokenReadOutcome } from "../../../ipc/contract";
import {
  buildErrorBody,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_GITHUB_CONNECTION,
  FIXTURE_ACCOUNT,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  type Call,
  type Handler,
} from "../../app/testing";
import { isStartRequested } from "./-start-flag";

/** A controller on this Mac, which the welcome greets as found. */
const LOCAL_URL = "http://127.0.0.1:4937";

const SETUP_TOKEN: SetupTokenReadOutcome = { _tag: "Token", token: "setup-token" };

const PASSWORD = "p".repeat(MIN_PASSWORD_LENGTH);

const [MOSS] = SIDEBAR_FIXTURE.runners;
const [WEBSHOP] = SIDEBAR_FIXTURE.projects;

/** The project the controller creates on the project step. */
const SHOP: Project = { ...WEBSHOP!, id: "01a06d02-7000-7000-8000-0000000000aa", name: "shop" };

/** The remote of the folder the user picks on the project step. */
const REMOTE = "git@github.com:rogier/shop.git";

/**
 * Returns the controller's record, with `localRunnerId` as the runner it
 * started and `model` as the model that text generation runs on.
 */
const buildControllerInfo = (
  localRunnerId: string | null,
  model: { providerAccountId: string; harnessId: string; model: string } | null = null,
) => ({
  id: "01a06d02-7800-7000-8000-000000000001",
  publicKey: "controller-key",
  version: "0.4.2",
  defaultRunnerId: null,
  localRunnerId,
  textGeneration: { model, lastFailure: null, unavailableReason: null },
});

/** The settings of a user whose account step marked the web app's onboarding done. */
const ONBOARDING_DONE = {
  controller: {},
  user: { "onboarding.completedSteps": [...ONBOARDING_STEPS] },
};

/**
 * The reads the first run makes once signed in, where `stubApi` does not
 * answer them or answers them for a user outside a first run.
 */
const FIRST_RUN_HANDLERS: Readonly<Record<string, Handler>> = {
  "GET /api/v1/controller": { body: buildControllerInfo(null) },
  "GET /api/v1/assistants": { body: { items: [] } },
  "GET /api/v1/settings": { body: ONBOARDING_DONE },
};

/** Returns the requests sent to `path` with `method`. */
const readCalls = (calls: readonly Call[], method: string, path: string): readonly Call[] =>
  calls.filter((call) => call.method === method && call.path === path);

/** Returns the room the first run draws behind its card. */
const readRoom = (): Element | null => document.querySelector(".fr-stage > *");

/** Returns the step heading on the card. */
const readHeading = (): string | null => screen.getByRole("heading", { level: 1 }).textContent;

/**
 * Opens the first run on `CONTROLLER_URL` for a signed-in user, with
 * `firstRun` as what main keeps of it and `handlers` on top of the reads
 * every first run makes.
 */
const openSignedIn = async ({
  firstRun = { putOff: [] },
  handlers = {},
}: {
  readonly firstRun?: FirstRunProgress;
  readonly handlers?: Readonly<Record<string, Handler>>;
} = {}) => {
  const calls = stubApi({ ...FIRST_RUN_HANDLERS, ...handlers });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer", firstRun });
  const app = await renderApp(fake);
  return { calls, fake, ...app };
};

afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
});

describe("the welcome, with no controller saved", () => {
  it("saves a local controller it finds and keeps waiting for reload", async () => {
    const fake = createFakeBridge({
      find: () => Promise.resolve({ _tag: "Found", origin: LOCAL_URL }),
    });
    await renderApp(fake);
    await waitFor(() => {
      expect(fake.savedUrls).toEqual([LOCAL_URL]);
    });
    expect(screen.getByRole("status").textContent).toBe("Looking for Hercule on this Mac…");
  });

  it("falls back to running locally when a found controller fails check, or when none is found", async () => {
    const fake = createFakeBridge({
      find: () => Promise.resolve({ _tag: "Found", origin: LOCAL_URL }),
      save: (url) => Promise.resolve({ _tag: "Unreachable", origin: url }),
    });
    await renderApp(fake);
    await screen.findByText("Hercule will run on this Mac");
    expect(fake.savedUrls).toEqual([LOCAL_URL]);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Open the office" }).disabled,
    ).toBe(false);
    expect(screen.queryByRole("list", { name: "Steps" })).toBeNull();
  });

  it("explains that this Mac is a runner, and connects only to another machine", async () => {
    const user = userEvent.setup();
    await renderApp(
      createFakeBridge({ find: () => Promise.resolve({ _tag: "Runner", running: true }) }),
    );
    expect(await screen.findByRole("heading", { name: "This Mac is a runner" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Connect to it" }));
    expect(readHeading()).toBe("Connect to Hercule on another machine");
    expect(screen.queryByRole("button", { name: "Use this Mac" })).toBeNull();
  });

  it("starts Hercule on Open the office once, ignoring double-press, and marks start requested", async () => {
    const user = userEvent.setup();
    const fake = createFakeBridge({
      start: () => Promise.resolve({ _tag: "Saved", origin: LOCAL_URL }),
    });
    await renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Open the office" }));
    expect(fake.startCount()).toBe(1);
    const button = screen.getByRole("button", { name: "Starting Hercule…" });
    expect(button.getAttribute("aria-busy")).toBe("true");
    button.focus();
    await user.keyboard("{Enter}");
    expect(fake.startCount()).toBe(1);
    expect(isStartRequested()).toBe(true);
  });

  it("explains a failed local start, opens logs in Finder, drops the mark, and retries", async () => {
    const user = userEvent.setup();
    const fake = createFakeBridge({
      start: () =>
        Promise.resolve({ _tag: "NoAnswer", origin: LOCAL_URL, logsFolder: "~/.hercule/logs" }),
    });
    await renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Open the office" }));
    expect(await screen.findByRole("heading", { name: "Hercule didn’t start" })).toBeTruthy();
    expect(isStartRequested()).toBe(false);
    await user.click(screen.getByRole("button", { name: "Show in Finder" }));
    expect(fake.logsFolderShowCount()).toBe(1);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(fake.startCount()).toBe(2);
  });

  it("saves the address of Hercule on another machine, explains a refusal, and goes back on Use this Mac", async () => {
    const user = userEvent.setup();
    const fake = createFakeBridge({
      save: () => Promise.resolve({ _tag: "Unreachable", origin: "http://build-box-1:4937" }),
    });
    await renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Connect to it" }));
    await user.type(screen.getByRole("textbox", { name: "Address" }), "http://build-box-1:4937");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(fake.savedUrls).toEqual(["http://build-box-1:4937"]);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not reach http://build-box-1:4937. Check that the controller is running.",
    );
    await user.click(screen.getByRole("button", { name: "Use this Mac" }));
    expect(screen.getByRole("button", { name: "Open the office" })).toBeTruthy();
  });
});

describe("the first run on a controller that is not set up", () => {
  const openNotSetUp = async ({
    url = CONTROLLER_URL,
    setupToken = SETUP_TOKEN,
    handlers = {},
  }: {
    readonly url?: string;
    readonly setupToken?: SetupTokenReadOutcome;
    readonly handlers?: Readonly<Record<string, Handler>>;
  } = {}) => {
    let setUp = false;
    const calls = stubApi({
      ...FIRST_RUN_HANDLERS,
      "GET /api/v1/setup": () => ({ body: { complete: setUp } }),
      "POST /api/v1/setup/complete": () => {
        setUp = true;
        return { body: { token: "login-token" } };
      },
      "PATCH /api/v1/settings": { body: { controller: {}, user: {} } },
      ...handlers,
    });
    const fake = createFakeBridge({ controllerUrl: url, setupToken });
    const app = await renderApp(fake);
    return { calls, fake, ...app };
  };

  it("greets a running local controller, goes to account step without restarting, validates password, and completes setup", async () => {
    const user = userEvent.setup();
    let firstRunWritesAtSettings = -1;
    const { calls, fake } = await openNotSetUp({
      url: LOCAL_URL,
      handlers: {
        "PATCH /api/v1/settings": () => {
          firstRunWritesAtSettings = fake.firstRunWrites.length;
          return { body: { controller: {}, user: {} } };
        },
      },
    });
    const room = readRoom();
    expect(screen.getByText("Hercule is running on this Mac")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open the office" }));
    expect(readHeading()).toBe("Create your account");
    expect(fake.startCount()).toBe(0);

    await user.type(screen.getByLabelText("Password"), "short");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(screen.getByRole("alert").textContent).toBe(
      `Use at least ${String(MIN_PASSWORD_LENGTH)} characters.`,
    );
    expect(readCalls(calls, "POST", "/api/v1/setup/complete")).toHaveLength(0);

    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Create account" }));

    await screen.findByRole("heading", { name: "Waiting for the runner" });
    expect(fake.tokenWrites).toEqual(["login-token"]);
    expect(readCalls(calls, "PATCH", "/api/v1/settings").map((call) => call.body)).toEqual([
      { user: { "onboarding.completedSteps": [...ONBOARDING_STEPS] } },
    ]);
    expect(firstRunWritesAtSettings).toBe(1);
    expect(readRoom()).toBe(room);
  });

  it("asks for the setup address when main has no setup token for the controller", async () => {
    await openNotSetUp({ setupToken: { _tag: "PasteNeeded" } });
    expect(readHeading()).toBe("Connect to Hercule on another machine");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Address" }).value).toBe(
      CONTROLLER_URL,
    );
  });

  it("recovers from a refused setup token and a failed settings write without duplicating setup", async () => {
    const user = userEvent.setup();
    let setUp = false;
    let refuseToken = true;
    let failSettings = true;
    const { calls, fake } = await openNotSetUp({
      handlers: {
        "GET /api/v1/setup": () => ({ body: { complete: setUp } }),
        "POST /api/v1/setup/complete": () => {
          if (refuseToken) {
            refuseToken = false;
            return { status: 401, body: buildErrorBody("unauthenticated", "bad setup token") };
          }
          setUp = true;
          return { body: { token: "login-token" } };
        },
        "PATCH /api/v1/settings": () =>
          failSettings
            ? { status: 500, body: buildErrorBody("internal", "settings are down") }
            : { body: { controller: {}, user: {} } },
      },
    });
    const read = vi.spyOn(fake.bridge.setupToken, "read");
    await user.type(screen.getByLabelText("Password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText(/Hercule refused the setup token/)).toBeTruthy();
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });

    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("settings are down")).toBeTruthy();

    failSettings = false;
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Waiting for the runner" })).toBeTruthy();
    expect(readCalls(calls, "POST", "/api/v1/setup/complete")).toHaveLength(2);
  });
});

describe("the first run's steps", () => {
  it("waits for the runner, then shows its coding tools once a push says it joined", async () => {
    let localRunnerId: string | null = null;
    const { live } = await openSignedIn({
      handlers: {
        "GET /api/v1/controller": () => ({ body: buildControllerInfo(localRunnerId) }),
        "GET /api/v1/runners": { body: { items: [MOSS] } },
      },
    });
    expect(readHeading()).toBe("Waiting for the runner");
    await waitFor(() => {
      expect(live.readTopics()).toContain("runner");
    });
    localRunnerId = MOSS!.id;
    act(() => {
      live.pushInvalidation("runner", [MOSS!.id]);
    });
    await waitFor(() => {
      expect(readHeading()).not.toBe("Waiting for the runner");
    });
  });

  describe("Add an account", () => {
    const MOSS_WITH_CLAUDE = {
      ...MOSS!,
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
    const ACCOUNTS_PATH = "/api/v1/provider-accounts";

    it("adds an account on the controller's runner alone, and lists it with its sign-in", async () => {
      const user = userEvent.setup();
      const stored: ProviderAccount[] = [];
      const created: ProviderAccount = {
        ...FIXTURE_ACCOUNT,
        id: "01a06d02-8000-7000-8000-0000000000c9",
        snapshots: [],
        identity: null,
        planLabel: null,
      };
      const { calls } = await openSignedIn({
        handlers: {
          "GET /api/v1/controller": { body: buildControllerInfo(MOSS!.id) },
          "GET /api/v1/runners": {
            body: {
              items: [
                MOSS_WITH_CLAUDE,
                { ...MOSS_WITH_CLAUDE, id: "01a06d02-beff-7037-9f5b-0000000000a1", name: "atlas" },
              ],
            },
          },
          "GET /api/v1/provider-accounts": () => ({ body: stored }),
          [`POST ${ACCOUNTS_PATH}`]: () => {
            stored.push(created);
            return { body: created };
          },
          [`POST ${ACCOUNTS_PATH}/${created.id}/sign-in`]: {
            body: { url: "https://claude.ai/oauth/authorize?code=1" },
          },
        },
      });
      expect(readHeading()).toBe("Add an account");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue" }).disabled).toBe(
        true,
      );

      await user.click(screen.getByRole("button", { name: "Add an account" }));
      const sheet = await screen.findByRole("dialog", { name: "Add an account" });
      await user.click(within(sheet).getByRole("button", { name: /Anthropic/ }));
      const machines = await within(sheet).findAllByRole("radio");
      expect(
        machines.map((machine) => machine.closest("label")?.querySelector("b")?.textContent),
      ).toEqual(["moss"]);
      await user.click(within(sheet).getByRole("button", { name: "Sign in" }));

      const login = await screen.findByRole("dialog", { name: /^Sign in to Anthropic on moss$/ });
      expect(await within(login).findByRole("textbox", { name: "Code" })).toBeTruthy();
      expect(readCalls(calls, "POST", ACCOUNTS_PATH).map((call) => call.body)).toEqual([
        { providerId: "anthropic/anthropic", kind: "subscription-per-machine" },
      ]);
    });
  });

  it("puts the providers off on Do this later, and marks them so in the ladder", async () => {
    const user = userEvent.setup();
    const { fake } = await openSignedIn();
    await user.click(screen.getByRole("button", { name: "Do this later" }));
    expect(await screen.findByRole("heading", { name: "Connect GitHub" })).toBeTruthy();
    expect(fake.firstRunWrites).toEqual([{ putOff: ["providers"] }]);

    const rungs = within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem");
    const [account, providers, github] = rungs;
    expect(github?.getAttribute("aria-current")).toBe("step");
    expect(within(account as HTMLElement).getByRole("img", { name: "Done" })).toBeTruthy();
    expect(within(providers as HTMLElement).getByRole("img", { name: "Put off" })).toBeTruthy();
  });

  describe("GitHub", () => {
    const START = {
      setupId: "setup-1",
      userCode: "WDJB-MJHT",
      verificationUri: "https://github.com/login/device",
      expiresAt: "2099-01-01T00:00:00.000Z",
      interval: 5,
    };
    const POLL_PATH = "/api/v1/oauth/device/poll";

    const advanceClock = (milliseconds: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(milliseconds);
      });

    const pumpUntil = async (predicate: () => boolean): Promise<void> => {
      for (let step = 0; step < 50; step++) {
        if (predicate()) return;
        await advanceClock(1);
      }
      throw new Error("the condition never became true");
    };

    const openGitHub = async (
      polls: readonly unknown[] = [{ status: "pending", interval: 5 }],
      buildStart: () => typeof START = () => START,
    ) => {
      let connections: readonly Connection[] = [];
      let index = 0;
      const app = await openSignedIn({
        firstRun: { putOff: ["providers"] },
        handlers: {
          "GET /api/v1/connections": () => ({ body: { items: connections } }),
          "POST /api/v1/oauth/device/start": () => ({ body: buildStart() }),
          [`POST ${POLL_PATH}`]: () => {
            const poll = polls[Math.min(index++, polls.length - 1)];
            if ((poll as { status: string }).status === "done")
              connections = [FIXTURE_GITHUB_CONNECTION];
            return { body: poll };
          },
          "POST /api/v1/connections": () => {
            connections = [FIXTURE_GITHUB_CONNECTION];
            return { status: 201, body: FIXTURE_GITHUB_CONNECTION };
          },
          "GET /api/v1/projects": { body: { items: [] } },
        },
      });
      expect(readHeading()).toBe("Connect GitHub");
      return app;
    };

    const signIn = async (): Promise<void> => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
      await pumpUntil(() => screen.queryByText(START.userCode) !== null);
    };

    it("completes device sign-in and advances to Add your first project", async () => {
      const { fake } = await openGitHub([
        { status: "pending", interval: 5 },
        { status: "done", connection: FIXTURE_GITHUB_CONNECTION },
      ]);
      await signIn();
      fireEvent.click(screen.getByRole("button", { name: "Open GitHub" }));
      expect(fake.openedLinks).toEqual([START.verificationUri]);
      await advanceClock(10_000);
      await pumpUntil(() => screen.queryByText("GitHub is connected") !== null);
      expect(screen.getByText("Connected as rogier")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await pumpUntil(() => screen.queryByText("Add your first project") !== null);
    });

    it("stops polling when skipped or expired, and recovers from declined sign-in", async () => {
      const { calls, fake } = await openGitHub(
        [
          { status: "denied", message: "The user declined." },
          { status: "pending", interval: 5 },
        ],
        () => ({ ...START, expiresAt: new Date(Date.now() + 12_000).toISOString() }),
      );
      await signIn();
      await advanceClock(5_000);
      await pumpUntil(() => screen.queryByRole("button", { name: "Start again" }) !== null);

      fireEvent.click(screen.getByRole("button", { name: "Start again" }));
      await pumpUntil(() => readCalls(calls, "POST", "/api/v1/oauth/device/start").length === 2);
      await advanceClock(12_000);
      await pumpUntil(
        () => screen.queryByText("The sign-in expired before it was approved.") !== null,
      );

      fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
      await pumpUntil(() => screen.queryByText("Add your first project") !== null);
      const polls = readCalls(calls, "POST", POLL_PATH).length;
      await advanceClock(60_000);
      expect(readCalls(calls, "POST", POLL_PATH)).toHaveLength(polls);
      expect(fake.firstRunWrites).toEqual([{ putOff: ["providers", "github"] }]);
    });

    it("connects with a pasted token after showing a controller refusal", async () => {
      const user = userEvent.setup();
      let refuse = true;
      let connections: readonly Connection[] = [];
      const { calls } = await openSignedIn({
        firstRun: { putOff: ["providers"] },
        handlers: {
          "GET /api/v1/connections": () => ({ body: { items: connections } }),
          "POST /api/v1/connections": () => {
            if (refuse) {
              refuse = false;
              return {
                status: 400,
                body: buildErrorBody("validation", "GitHub refused the token."),
              };
            }
            connections = [FIXTURE_GITHUB_CONNECTION];
            return { status: 201, body: FIXTURE_GITHUB_CONNECTION };
          },
          "GET /api/v1/projects": { body: { items: [] } },
        },
      });
      await user.click(screen.getByRole("button", { name: "Paste a token instead" }));
      const field = screen.getByLabelText("Personal access token");
      await user.type(field, "ghp_bad");
      await user.click(screen.getByRole("button", { name: "Connect" }));
      expect((await screen.findByRole("alert")).textContent).toContain("GitHub refused the token.");

      await user.clear(field);
      await user.type(field, " ghp_secret ");
      await user.click(screen.getByRole("button", { name: "Connect" }));
      expect(await screen.findByText("GitHub is connected")).toBeTruthy();
      expect(readCalls(calls, "POST", "/api/v1/connections").at(-1)?.body).toEqual({
        type: GITHUB_CONNECTION_TYPE,
        credentials: { pat: "ghp_secret" },
      });
    });
  });

  it("creates the project without a repository while GitHub is put off, and offers to connect it now", async () => {
    const user = userEvent.setup();
    let projects: readonly Project[] = [];
    const calls = stubApi({
      ...FIRST_RUN_HANDLERS,
      "GET /api/v1/runners": {
        body: {
          items: [
            {
              ...MOSS!,
              facts: {
                os: "darwin",
                arch: "arm64",
                totalMemoryBytes: 1024,
                docker: false,
                toolchains: [],
                harnesses: [],
                adapters: [],
                identityPort: 4939,
              },
            },
          ],
        },
      },
      "GET /api/v1/workspaces": { body: { items: [] } },
      "GET /api/v1/projects": () => ({ body: { items: projects } }),
      "POST /api/v1/projects": () => {
        projects = [SHOP];
        return { body: SHOP };
      },
    });
    const fake = createFakeBridge({
      controllerUrl: CONTROLLER_URL,
      token: "bearer",
      firstRun: { putOff: ["providers", "github"] },
      runnerIdentities: { 4939: MOSS!.id },
      pickFolder: () =>
        Promise.resolve({
          _tag: "Repository",
          path: "/Users/fixture/shop",
          name: "shop",
          remote: REMOTE,
          branch: "main",
        }),
    });
    await renderApp(fake);
    expect(readHeading()).toBe("Add your first project");

    await user.click(screen.getByRole("button", { name: "Choose a folder…" }));
    await user.click(await screen.findByRole("button", { name: "Connect GitHub now" }));
    expect(readHeading()).toBe("Connect GitHub");
    await user.click(screen.getByRole("button", { name: "Skip for now" }));

    expect(await screen.findByText("Add your first project")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Choose a folder…" }));
    await user.click(
      await screen.findByRole("button", { name: "Add project without a repository" }),
    );
    expect(await screen.findByText("Your office is open")).toBeTruthy();
    expect(readCalls(calls, "POST", "/api/v1/projects")).toHaveLength(1);
    expect(readCalls(calls, "POST", "/api/v1/resources")).toHaveLength(0);
  });

  describe("All set", () => {
    it("reads the text generation model, ends first run, and opens the New thread draft in the project", async () => {
      const user = userEvent.setup();
      let reads = 0;
      const sonnet = {
        providerAccountId: FIXTURE_ACCOUNT.id,
        harnessId: "claude-code/claude-code",
        model: "claude-sonnet-5",
      };
      const { calls, fake, router } = await openSignedIn({
        firstRun: { putOff: [] },
        handlers: {
          "GET /api/v1/controller": () => {
            reads += 1;
            return { body: buildControllerInfo(MOSS!.id, reads === 1 ? null : sonnet) };
          },
          "GET /api/v1/runners": { body: { items: [MOSS] } },
          "GET /api/v1/provider-accounts": { body: [FIXTURE_ACCOUNT] },
          "GET /api/v1/connections": { body: { items: [FIXTURE_GITHUB_CONNECTION] } },
          "GET /api/v1/projects": { body: { items: [WEBSHOP] } },
        },
      });
      expect(screen.getByText("Your office is open")).toBeTruthy();
      expect(await screen.findByText("Anthropic · Claude Sonnet 5")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Start your first thread" }));
      await waitFor(() => {
        expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
      });
      expect(fake.firstRunWrites).toEqual([null]);
      expect(readCalls(calls, "PATCH", "/api/v1/settings")).toHaveLength(0);
    });

    it("supports revisiting put-off steps, retries failed onboarding write, and marks onboarding done before ending", async () => {
      const user = userEvent.setup();
      let failSettings = true;
      let firstRunWritesAtSettings = -1;
      const { calls, fake, router } = await openSignedIn({
        firstRun: { putOff: ["providers", "github"] },
        handlers: {
          "GET /api/v1/settings": { body: { controller: {}, user: {} } },
          "PATCH /api/v1/settings": () => {
            if (failSettings) {
              return { status: 500, body: buildErrorBody("internal", "settings are down") };
            }
            firstRunWritesAtSettings = fake.firstRunWrites.length;
            return { body: ONBOARDING_DONE };
          },
          "GET /api/v1/projects": { body: { items: [WEBSHOP] } },
        },
      });
      const [doProviders] = screen.getAllByRole("button", { name: "Do it now" });
      await user.click(doProviders!);
      expect(readHeading()).toBe("Waiting for the runner");
      await user.click(screen.getByRole("button", { name: "Do this later" }));
      const writesBefore = fake.firstRunWrites.length;

      await user.click(await screen.findByRole("button", { name: "Add an account" }));
      expect(await screen.findByText("settings are down")).toBeTruthy();
      expect(fake.firstRunWrites).toHaveLength(writesBefore);
      expect(router.state.location.pathname).toBe("/first-run");

      failSettings = false;
      await user.click(screen.getByRole("button", { name: "Add an account" }));
      await waitFor(() => {
        expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
      });
      expect(readCalls(calls, "PATCH", "/api/v1/settings").at(-1)?.body).toEqual({
        user: { "onboarding.completedSteps": [...ONBOARDING_STEPS] },
      });
      expect(firstRunWritesAtSettings).toBe(writesBefore);
      expect(fake.firstRunWrites.at(-1)).toBeNull();
    });
  });
});
