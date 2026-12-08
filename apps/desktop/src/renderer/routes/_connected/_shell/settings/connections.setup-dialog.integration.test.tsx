/**
 * Tests the setup of a Connection in Settings > Connections, opened from Add
 * a Connection and from a row's Reconnect…: pasted credentials, the device
 * flow, OAuth, and a setup this version cannot run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Connection, PluginDetail } from "@hercule/contract";
import type { Bridge } from "../../../../../ipc/bridge";
import type { LinkOpenOutcome } from "../../../../../ipc/contract";
import { forgetLastSettingsSection } from "../../../../app/last-settings-section";
import {
  buildErrorBody,
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  type Call,
  type Handler,
} from "../../../../app/testing";

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

// The sidebar's thread list draws only the rows that fit its height.
beforeEach(() => {
  stubElementSize(272, 800);
});

// The section opened last is kept in memory for as long as the app runs,
// which in a test file is every test.
afterEach(() => {
  forgetLastSettingsSection();
  vi.useRealTimers();
});

/** Returns a plugin that declares one Connection type, `<id>/<word>`, with `setup`. */
const buildPlugin = (
  id: string,
  word: string,
  displayName: string,
  setup: ReadonlyArray<PluginDetail["contributions"][number]["definition"]>,
): PluginDetail => ({
  id,
  displayName: `Plugin ${id}`,
  hostApi: 1,
  capabilities: ["connections"],
  enabled: true,
  status: { _tag: "active" },
  config: {},
  contributions: [
    {
      extensionPoint: "connection-type",
      id: `${id}/${word}`,
      definition: { type: `${id}/${word}`, displayName, setup },
    },
  ],
  intake: { eventKinds: [], signalKinds: [] },
  entityKinds: [],
});

/**
 * Returns a plugin that declares an OAuth type with the public client
 * `publicClient`, and, for a client created at setup, the checklist step a
 * plugin writes in front of the sign-in.
 */
const buildClientPlugin = (
  id: string,
  word: string,
  displayName: string,
  publicClient: {
    readonly redirectUris: readonly string[];
    readonly clientId?: string;
    readonly createdAtSetup?: {
      readonly fields: readonly {
        readonly name: string;
        readonly label: string;
        readonly secret: boolean;
        readonly help: string;
      }[];
    };
  },
): PluginDetail => {
  const base = buildPlugin(id, word, displayName, []);
  return {
    ...base,
    contributions: [
      {
        extensionPoint: "connection-type",
        id: `${id}/${word}`,
        definition: {
          type: `${id}/${word}`,
          displayName,
          setup: [
            ...(publicClient.createdAtSetup !== undefined
              ? [
                  {
                    kind: "checklist",
                    markdown:
                      "Hercule adds a small app.\n\n1. Open [api.example/apps](https://api.example/apps).",
                  },
                ]
              : []),
            { kind: "oauth" },
          ],
          oauth: {
            authorizationUrl: "https://example.test/authorize",
            tokenUrl: "https://example.test/token",
            scopes: [],
            publicClient,
          },
        },
      },
    ],
  };
};

/** A plugin whose checklist tries to load an image, embed HTML and link to a script. */
const PIXEL_CHECKLIST = [
  "Read this first.",
  "",
  "![the Generate Token button](https://tracker.example/pixel.png)",
  "",
  '<img src="https://tracker.example/embedded.png"> and [a script](javascript:alert(1)).',
  "",
  "1. Open [the page](https://api.example/apps).",
].join("\n");

const PLUGINS: readonly PluginDetail[] = [
  // A field named like an inherited property is an ordinary field.
  buildClientPlugin("oddsy", "odd", "Oddsy", {
    createdAtSetup: {
      fields: [{ name: "constructor", label: "Odd token", secret: true, help: "Used once." }],
    },
    redirectUris: ["http://127.0.0.1/callback"],
  }),
  buildPlugin("pixel", "pixel", "Pixel", [
    { kind: "checklist", markdown: PIXEL_CHECKLIST },
    { kind: "oauth" },
  ]),
  buildPlugin("github", "github", "GitHub", [
    { kind: "device" },
    {
      kind: "credentials",
      fields: [{ name: "pat", label: "Personal access token" }],
    },
  ]),
  buildPlugin("paper-trail", "paper", "Paper Trail", [
    { kind: "checklist", markdown: "Create a key under Settings › API.\nIt shows only once." },
    {
      kind: "credentials",
      fields: [
        { name: "token", label: "Access token" },
        { name: "secret", label: "Signing secret", help: "Under the key, on the same page." },
      ],
    },
  ]),
  // No plugin in the binary uses OAuth, so this one stands in.
  buildPlugin("mailbox", "mail", "Mailbox", [{ kind: "oauth" }]),
  buildClientPlugin("slack", "slack", "Slack", {
    createdAtSetup: {
      fields: [
        {
          name: "configurationToken",
          label: "Configuration token",
          secret: true,
          help: "Hercule uses it once to create the Slack app, and does not keep it.",
        },
      ],
    },
    redirectUris: ["http://127.0.0.1/oauth/callback", "http://127.0.0.1/callback"],
  }),
  // A shipped client that registered the controller's callback only, as Linear's does.
  buildClientPlugin("linear", "linear", "Linear", {
    clientId: "linear-client",
    redirectUris: ["http://127.0.0.1:4937/oauth/callback"],
  }),
  buildPlugin("chatter", "chat", "Chatter", [{ kind: "pairing" }]),
  // A step kind from a newer host, which this version does not know.
  buildPlugin("pigeon", "coop", "Pigeon Post", [{ kind: "carrier-pigeon" }]),
];

/** Returns a Connection of `type`, labelled `label`. */
const buildConnection = (id: string, type: string, label: string): Connection => ({
  id,
  type,
  label,
  displayName: label,
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: "2026-09-05T09:00:00.000Z",
  updatedAt: "2026-09-05T09:00:00.000Z",
});

const OFFICE_PAPERS: Connection = {
  ...buildConnection("01a06d02-7700-7000-8000-000000000002", "paper-trail/paper", "Office papers"),
  status: "needs-reauth",
};

const START_PATH = "/api/v1/oauth/device/start";
const POLL_PATH = "/api/v1/oauth/device/poll";

/** A device code that lasts 15 minutes from the moment it is built. */
const buildDeviceStart = () => ({
  setupId: "setup-1",
  userCode: "WDJB-MJHT",
  verificationUri: "https://github.com/login/device",
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  interval: 5,
});

/**
 * Opens Settings > Connections on a controller that holds `connections`,
 * with the test's `handlers` over the defaults, and returns the app, the
 * calls and the fake bridge. `connections` may be a function, so a test can
 * change what the controller holds.
 */
const openConnections = async (
  handlers: Readonly<Record<string, Handler>> = {},
  connections: () => readonly Connection[] = () => [OFFICE_PAPERS],
  bridgeOptions: {
    readonly signInReturn?: Bridge["signInReturn"];
    readonly openLink?: (url: string) => Promise<LinkOpenOutcome>;
  } = {},
) => {
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, plugins: PLUGINS }),
    "GET /api/v1/connections": () => ({ body: { items: connections() } }),
    ...handlers,
  });
  const fake = createFakeBridge({
    controllerUrl: CONTROLLER_URL,
    token: "bearer",
    ...bridgeOptions,
  });
  const app = await renderApp(fake, { path: "/settings/connections" });
  return { calls, fake, ...app };
};

/**
 * Presses `button`, then the item named `name` in the menu it opens. jsdom
 * has no popover API, so the menu counts as hidden there, and a hidden menu
 * has no accessible name to find it by.
 */
const chooseMenuItem = async (button: HTMLElement, name: string | RegExp): Promise<void> => {
  await userEvent.click(button);
  const menu = document.getElementById(button.getAttribute("popovertarget")!)!;
  await userEvent.click(within(menu).getByRole("menuitem", { name, hidden: true }), {
    pointerEventsCheck: 0,
  });
};

/** Picks `typeName` from Add a Connection and returns the dialog it opens. */
const openSetup = async (typeName: string): Promise<HTMLDialogElement> => {
  await chooseMenuItem(
    await screen.findByRole("button", { name: "Add a Connection" }),
    new RegExp(`^${typeName}`),
  );
  return screen.findByRole<HTMLDialogElement>("dialog", { name: `Connect ${typeName}` });
};

/** Returns the requests sent to `method` `path`. */
const readCalls = (calls: readonly Call[], method: string, path: string): readonly Call[] =>
  calls.filter((call) => call.method === method && call.path === path);

/** Waits until no dialog is open. */
const waitForClosed = () =>
  waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });

describe("the setup of a Connection with pasted credentials", () => {
  it("closes on Cancel without sending, then sends credentials and closes on submit", async () => {
    let connections: readonly Connection[] = [];
    const created = buildConnection(
      "01a06d02-7700-7000-8000-000000000003",
      "paper-trail/paper",
      "acme",
    );
    const { calls } = await openConnections(
      {
        "POST /api/v1/connections": () => {
          connections = [created];
          return { status: 201, body: created };
        },
      },
      () => connections,
    );
    const first = within(await openSetup("Paper Trail"));
    await userEvent.click(first.getByRole("button", { name: "Cancel" }));
    await waitForClosed();
    expect(readCalls(calls, "POST", "/api/v1/connections")).toHaveLength(0);

    const view = within(await openSetup("Paper Trail"));
    const token = view.getByLabelText<HTMLInputElement>("Access token");
    expect(token.type).toBe("password");
    expect(token.autocomplete).toBe("off");
    await userEvent.type(token, "k-123");
    await userEvent.type(view.getByLabelText("Signing secret"), "s-456{Enter}");

    await waitForClosed();
    expect(readCalls(calls, "POST", "/api/v1/connections").map((call) => call.body)).toEqual([
      { type: "paper-trail/paper", credentials: { token: "k-123", secret: "s-456" } },
    ]);
    await waitFor(() => {
      expect(readCalls(calls, "GET", "/api/v1/connections").length).toBeGreaterThan(1);
    });
  });

  it("shows a refused field error, clears it on typing, and shows a general form error", async () => {
    let answer: { status: number; body: unknown } = {
      status: 400,
      body: {
        error: {
          code: "validation",
          message: "The credentials were refused.",
          details: {
            issues: [{ path: ["credentials", "token"], message: "that key was revoked" }],
          },
        },
      },
    };
    await openConnections({ "POST /api/v1/connections": () => answer });
    const dialog = await openSetup("Paper Trail");
    const view = within(dialog);

    await userEvent.type(view.getByLabelText("Access token"), "old");
    await userEvent.click(view.getByRole("button", { name: "Connect" }));
    expect((await view.findByRole("alert")).textContent).toBe("that key was revoked");
    expect(dialog.open).toBe(true);

    await userEvent.type(view.getByLabelText("Access token"), "-new");
    expect(view.queryByRole("alert")).toBeNull();

    answer = { status: 400, body: buildErrorBody("validation", "Paper Trail refused the pair.") };
    await userEvent.click(view.getByRole("button", { name: "Connect" }));
    expect((await view.findByRole("alert")).textContent).toBe("Paper Trail refused the pair.");
  });

  it("locks the form while saving, drops the secret from the mutation cache, and supports Reconnect", async () => {
    let answerCreate: (answer: { status: number; body: unknown }) => void = () => undefined;
    const created = buildConnection(
      "01a06d02-7700-7000-8000-000000000007",
      "github/github",
      "rogier",
    );
    const reconnectPath = `/api/v1/connections/${OFFICE_PAPERS.id}/credentials`;
    const { calls, context } = await openConnections({
      "POST /api/v1/connections": () =>
        new Promise((resolve) => {
          answerCreate = resolve;
        }),
      [`POST ${reconnectPath}`]: { body: { ...OFFICE_PAPERS, status: "connected" } },
    });
    const view = within(await openSetup("GitHub"));
    await userEvent.click(view.getByRole("button", { name: "Paste a token instead" }));
    const token = view.getByLabelText<HTMLInputElement>("Personal access token");
    await userEvent.type(token, "ghp-1{Enter}");
    expect(view.getByRole("button", { name: "Connecting…" }).getAttribute("aria-busy")).toBe(
      "true",
    );
    await userEvent.type(token, "-more");
    expect(token.value).toBe("ghp-1");
    expect(
      view.getByRole<HTMLButtonElement>("button", { name: "Sign in with GitHub instead" }).disabled,
    ).toBe(true);

    answerCreate({ status: 201, body: created });
    await waitForClosed();
    await waitFor(() => {
      expect(context.queryClient.getMutationCache().getAll()).toHaveLength(0);
    });

    await chooseMenuItem(
      await screen.findByRole("button", { name: "More for Paper Trail · Office papers" }),
      "Reconnect…",
    );
    const reconnect = within(
      await screen.findByRole("dialog", { name: "Reconnect Paper Trail · Office papers" }),
    );
    await userEvent.type(reconnect.getByLabelText("Access token"), "k-789");
    await userEvent.type(reconnect.getByLabelText("Signing secret"), "s-000");
    await userEvent.click(reconnect.getByRole("button", { name: "Connect" }));
    await waitForClosed();
    expect(readCalls(calls, "POST", reconnectPath).map((call) => call.body)).toEqual([
      { credentials: { token: "k-789", secret: "s-000" } },
    ]);
  });
});

describe("the setup of a Connection with a device code", () => {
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

  const openGitHub = async (polls: readonly unknown[] = [{ status: "pending", interval: 5 }]) => {
    let connections: readonly Connection[] = [];
    let index = 0;
    const github = buildConnection(
      "01a06d02-7700-7000-8000-000000000004",
      "github/github",
      "rogier",
    );
    const app = await openConnections(
      {
        [`POST ${START_PATH}`]: () => ({ body: buildDeviceStart() }),
        [`POST ${POLL_PATH}`]: () => {
          const poll = polls[Math.min(index++, polls.length - 1)] as { status: string };
          if (poll.status === "done") {
            connections = [github];
            return { body: { status: "done", connection: github } };
          }
          return { body: poll };
        },
      },
      () => connections,
    );
    const dialog = await openSetup("GitHub");
    return { ...app, dialog, view: within(dialog) };
  };

  const signIn = async (dialog: HTMLElement): Promise<void> => {
    const view = within(dialog);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fireEvent.click(view.getByRole("button", { name: "Sign in with GitHub" }));
    await pumpUntil(() => view.queryByText("WDJB-MJHT") !== null);
  };

  it("shows the code, opens the provider, and closes once the user approves", async () => {
    const { calls, dialog, fake, view } = await openGitHub([
      { status: "pending", interval: 5 },
      { status: "done" },
    ]);
    await signIn(dialog);

    expect(view.getByText("WDJB-MJHT")).toBeTruthy();
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Open GitHub" }));
    fireEvent.click(view.getByRole("button", { name: "Open GitHub" }));
    expect(fake.openedLinks).toEqual(["https://github.com/login/device"]);

    await advanceClock(10_000);
    await pumpUntil(() => screen.queryByRole("dialog") === null);
    expect(readCalls(calls, "POST", START_PATH).map((call) => call.body)).toEqual([
      { type: "github/github" },
    ]);
    expect(readCalls(calls, "POST", POLL_PATH)).toHaveLength(2);
  });

  it("handles declined and expired device codes with Start again", async () => {
    const { calls, dialog, view } = await openGitHub([
      { status: "denied", message: "The user declined." },
      { status: "pending", interval: 5 },
    ]);
    await signIn(dialog);
    await advanceClock(5_000);
    await pumpUntil(() => view.queryByRole("button", { name: "Start again" }) !== null);
    expect(view.getByText("The sign-in was declined, so nothing changed.")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Start again" }));
    await pumpUntil(() => readCalls(calls, "POST", START_PATH).length === 2);
    await pumpUntil(() => view.queryByText("WDJB-MJHT") !== null);

    await advanceClock(15 * 60_000);
    await pumpUntil(() => view.queryByRole("button", { name: "Start again" }) !== null);
    expect(view.getByText("The sign-in expired before it was approved.")).toBeTruthy();
  });

  it("stops polling on Cancel and dialog close", async () => {
    const { calls, dialog, view } = await openGitHub();
    await signIn(dialog);
    await advanceClock(5_000);
    await pumpUntil(() => readCalls(calls, "POST", POLL_PATH).length === 1);

    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    await pumpUntil(() => view.queryByRole("button", { name: "Sign in with GitHub" }) !== null);
    await advanceClock(60_000);
    expect(readCalls(calls, "POST", POLL_PATH)).toHaveLength(1);

    await signIn(dialog);
    await advanceClock(5_000);
    await pumpUntil(() => readCalls(calls, "POST", POLL_PATH).length === 2);
    act(() => {
      dialog.close();
    });
    await pumpUntil(() => screen.queryByRole("dialog") === null);
    await advanceClock(60_000);
    expect(readCalls(calls, "POST", POLL_PATH)).toHaveLength(2);
  });

  it("drops a late device code after switching to pasting a token, and reports start failures", async () => {
    let answerStart: (answer: { status?: number; body: unknown }) => void = () => undefined;
    const { calls, context } = await openConnections({
      [`POST ${START_PATH}`]: () =>
        new Promise((resolve) => {
          answerStart = resolve;
        }),
    });
    const view = within(await openSetup("GitHub"));
    await userEvent.click(view.getByRole("button", { name: "Sign in with GitHub" }));
    await userEvent.click(view.getByRole("button", { name: "Sign in with GitHub" }));
    expect(readCalls(calls, "POST", START_PATH)).toHaveLength(1);

    await userEvent.click(view.getByRole("button", { name: "Paste a token instead" }));
    answerStart({ body: buildDeviceStart() });
    await waitFor(() => {
      expect(context.queryClient.isMutating()).toBe(0);
    });
    expect(view.queryByText("WDJB-MJHT")).toBeNull();
    expect(view.getByLabelText("Personal access token")).toBeTruthy();

    await userEvent.click(view.getByRole("button", { name: "Sign in with GitHub instead" }));
    await userEvent.click(view.getByRole("button", { name: "Sign in with GitHub" }));
    answerStart({
      status: 409,
      body: buildErrorBody("invalid_state", "GitHub could not be reached."),
    });
    expect(await view.findByText(/GitHub could not be reached\./)).toBeTruthy();
  });
});

describe("the setup of a Connection with OAuth", () => {
  it("opens the provider's page with origin, supports Open again, and closes when the Connection arrives", async () => {
    let connections: readonly Connection[] = [OFFICE_PAPERS];
    const authorizationUrl = "https://mail.example/authorize?state=abc";
    const { calls, fake, live } = await openConnections(
      { "POST /api/v1/oauth/start": { body: { authorizationUrl } } },
      () => connections,
    );
    const dialog = await openSetup("Mailbox");
    const view = within(dialog);

    expect(view.getByText("http://controller.test/oauth/callback")).toBeTruthy();
    await userEvent.click(view.getByRole("button", { name: "Sign in with Mailbox" }));
    expect(await view.findByText("Finish in your browser")).toBeTruthy();
    expect(fake.openedLinks).toEqual([authorizationUrl]);
    expect(readCalls(calls, "POST", "/api/v1/oauth/start").map((call) => call.body)).toEqual([
      { type: "mailbox/mail", origin: "http://controller.test" },
    ]);

    await userEvent.click(view.getByRole("button", { name: "Open again" }));
    expect(fake.openedLinks).toEqual([authorizationUrl, authorizationUrl]);

    const other = buildConnection("01a06d02-7700-7000-8000-000000000005", "paper-trail/paper", "b");
    connections = [OFFICE_PAPERS, other];
    live.pushInvalidation("connection", [other.id]);
    await waitFor(() => {
      expect(readCalls(calls, "GET", "/api/v1/connections").length).toBeGreaterThan(1);
    });
    expect(dialog.open).toBe(true);

    const mail = buildConnection("01a06d02-7700-7000-8000-000000000006", "mailbox/mail", "me");
    connections = [OFFICE_PAPERS, other, mail];
    live.pushInvalidation("connection", [mail.id]);
    await waitForClosed();
  });

  it("reports start failures, non-web URLs, and browser open failures", async () => {
    let reply: { status?: number; body: unknown } = {
      status: 409,
      body: buildErrorBody("invalid_state", "Mailbox has no client credentials."),
    };
    const { fake } = await openConnections({
      "POST /api/v1/oauth/start": () => reply,
    });
    let view = within(await openSetup("Mailbox"));

    await userEvent.click(view.getByRole("button", { name: "Sign in with Mailbox" }));
    expect((await view.findByRole("alert")).textContent).toBe("Mailbox has no client credentials.");

    reply = { body: { authorizationUrl: "file:///etc/passwd" } };
    await userEvent.click(view.getByRole("button", { name: "Sign in with Mailbox" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "not a web address, so it was not opened",
    );
    expect(fake.openedLinks).toEqual([]);

    await userEvent.click(view.getByRole("button", { name: "Cancel" }));
    await waitForClosed();
    view = within(await openSetup("Mailbox"));
    vi.spyOn(fake.bridge.link, "open").mockRejectedValueOnce(new Error("No browser is set."));
    reply = { body: { authorizationUrl: "https://mail.example/authorize?state=abc" } };
    await userEvent.click(view.getByRole("button", { name: "Sign in with Mailbox" }));
    expect((await view.findByRole("alert")).textContent).toBe(
      "The browser did not open the sign-in page: No browser is set.",
    );
    await userEvent.click(view.getByRole("button", { name: "Open again" }));
    await waitFor(() => {
      expect(view.queryByRole("alert")).toBeNull();
    });
  });
});

/** What main answers a wait for the browser's return. */
type ReturnOutcome =
  | { readonly _tag: "received"; readonly callbackQuery: string }
  | { readonly _tag: "cancelled" }
  | { readonly _tag: "timed-out" };

/**
 * Plays main's `signInReturn`: a listener on `redirectUri` (or none when
 * `listens` is false), whose wait the test settles with `comeBack`.
 */
const buildSignInReturn = (listens = true) => {
  const waits: ((outcome: ReturnOutcome) => void)[] = [];
  return {
    waits,
    comeBack: (callbackQuery: string) => waits[0]!({ _tag: "received", callbackQuery }),
    listen: vi.fn(() =>
      Promise.resolve(
        listens
          ? ({
              _tag: "listening",
              listenerId: "l-1",
              redirectUri: "http://127.0.0.1:51234/callback",
            } as const)
          : ({ _tag: "unavailable" } as const),
      ),
    ),
    wait: vi.fn(
      () =>
        new Promise<ReturnOutcome>((resolve) => {
          waits.push(resolve);
        }),
    ),
    cancel: vi.fn(() => Promise.resolve(undefined)),
  };
};

const START_OAUTH = "/api/v1/oauth/start";
const FINISH_OAUTH = "/api/v1/oauth/finish";
const SLACK_AUTHORIZATION_URL = "https://slack.example/authorize?state=s1";
const SLACK_TOKEN = "not-a-real-configuration-token-1";

const NEEDS_REAUTH_SLACK: Connection = {
  ...buildConnection("01a06d02-7700-7000-8000-000000000009", "slack/slack", "work"),
  status: "needs-reauth",
};

/** The Connection that `connection.finishOAuth` answers. */
const SLACK_CONNECTED: Connection = { ...NEEDS_REAUTH_SLACK, status: "connected" };

/** Opens Slack's setup with a listener that the test settles. */
const openSlackSetup = async (
  handlers: Readonly<Record<string, Handler>> = {},
  signInReturn = buildSignInReturn(),
  openLink?: (url: string) => Promise<LinkOpenOutcome>,
) => {
  const app = await openConnections(
    {
      [`POST ${START_OAUTH}`]: { body: { authorizationUrl: SLACK_AUTHORIZATION_URL } },
      ...handlers,
    },
    () => [],
    { signInReturn, ...(openLink === undefined ? {} : { openLink }) },
  );
  const dialog = await openSetup("Slack");
  return { ...app, signInReturn, dialog, view: within(dialog) };
};

describe("the setup of a Connection whose client is created at setup", () => {
  it("sends the token with the listener's address, arms wait before opening browser, and finishes", async () => {
    let answerStart: (answer: { body: unknown }) => void = () => undefined;
    let answerFinish: (answer: { body: unknown }) => void = () => undefined;
    const { calls, fake, signInReturn, dialog, view, context } = await openSlackSetup({
      [`POST ${START_OAUTH}`]: () =>
        new Promise((resolve) => {
          answerStart = resolve;
        }),
      [`POST ${FINISH_OAUTH}`]: () =>
        new Promise((resolve) => {
          answerFinish = resolve;
        }),
    });
    const open = vi.spyOn(fake.bridge.link, "open");
    const button = () => view.getByRole<HTMLButtonElement>("button", { name: "Continue in Slack" });
    expect(button().disabled).toBe(true);
    const token = view.getByLabelText<HTMLInputElement>("Configuration token");
    expect(token.type).toBe("password");
    await userEvent.type(token, `${SLACK_TOKEN}{Enter}`);

    expect(
      view.getByRole("button", { name: "Creating the Slack app…" }).getAttribute("aria-busy"),
    ).toBe("true");
    expect(token.value).toBe("");
    expect(context.queryClient.getMutationCache().getAll()).toHaveLength(0);
    answerStart({ body: { authorizationUrl: SLACK_AUTHORIZATION_URL } });

    expect(
      await view.findByText("Approve Hercule in your browser, then come back here."),
    ).toBeTruthy();
    expect(readCalls(calls, "POST", START_OAUTH).map((call) => call.body)).toEqual([
      {
        type: "slack/slack",
        redirectUri: "http://127.0.0.1:51234/callback",
        clientValues: { configurationToken: SLACK_TOKEN },
      },
    ]);
    expect(signInReturn.wait.mock.invocationCallOrder[0]).toBeLessThan(
      open.mock.invocationCallOrder[0]!,
    );
    expect(dialog.textContent).not.toContain(SLACK_TOKEN);

    signInReturn.comeBack("code=c1&state=s1");
    await waitFor(() => {
      expect(readCalls(calls, "POST", FINISH_OAUTH)).toHaveLength(1);
    });
    expect(context.queryClient.getMutationCache().getAll()).toHaveLength(0);
    answerFinish({ body: SLACK_CONNECTED });

    await waitForClosed();
    expect(readCalls(calls, "POST", FINISH_OAUTH).map((call) => call.body)).toEqual([
      { callbackQuery: "code=c1&state=s1" },
    ]);
  });

  it("keeps the return address on network/server failure, and ends sign-in with Start again on controller refusal", async () => {
    let attempts = 0;
    const { calls, signInReturn, view } = await openSlackSetup({
      [`POST ${FINISH_OAUTH}`]: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("The network is down.");
        if (attempts === 2) return { status: 500, body: buildErrorBody("internal", "Boom.") };
        return {
          status: 409,
          body: buildErrorBody("invalid_state", "Slack refused the code."),
        };
      },
    });
    await userEvent.type(view.getByLabelText("Configuration token"), `${SLACK_TOKEN}{Enter}`);
    await view.findByText("Approve Hercule in your browser, then come back here.");
    signInReturn.comeBack("code=c1&state=s1");

    expect(
      await view.findByText(
        "The controller could not be reached, so the sign-in is not finished. Try again.",
      ),
    ).toBeTruthy();
    expect(view.getByLabelText<HTMLInputElement>("Address").value).toBe("code=c1&state=s1");

    await userEvent.click(view.getByRole("button", { name: "Finish" }));
    expect(
      await view.findByText("The controller failed while finishing the sign-in. Try again."),
    ).toBeTruthy();

    await userEvent.click(view.getByRole("button", { name: "Finish" }));
    expect(await view.findByText(/Slack refused the code\./)).toBeTruthy();
    await userEvent.click(view.getByRole("button", { name: "Start again" }));
    expect(view.getByLabelText<HTMLInputElement>("Configuration token").value).toBe("");
    expect(readCalls(calls, "POST", FINISH_OAUTH)).toHaveLength(3);
  });

  it("shows why the app could not be made, clearing the token and enabling retry", async () => {
    const { view } = await openSlackSetup({
      [`POST ${START_OAUTH}`]: {
        status: 400,
        body: buildErrorBody("validation", "This configuration token has expired. Make a new one."),
      },
    });
    const token = view.getByLabelText<HTMLInputElement>("Configuration token");
    await userEvent.type(token, SLACK_TOKEN);
    await userEvent.click(view.getByRole("button", { name: "Continue in Slack" }));

    expect((await view.findByRole("alert")).textContent).toBe(
      "This configuration token has expired. Make a new one.",
    );
    expect(token.value).toBe("");
    const button = view.getByRole<HTMLButtonElement>("button", { name: "Continue in Slack" });
    expect(button.disabled).toBe(true);
    await userEvent.type(token, "not-a-real-configuration-token-2");
    expect(button.disabled).toBe(false);
    expect(view.queryByRole("alert")).toBeNull();
  });

  it("cancels the listener on Cancel/Esc and ignores any late browser return", async () => {
    const { calls, dialog, signInReturn, view } = await openSlackSetup({
      [`POST ${FINISH_OAUTH}`]: { body: SLACK_CONNECTED },
    });
    await userEvent.type(view.getByLabelText("Configuration token"), `${SLACK_TOKEN}{Enter}`);
    await view.findByText("Approve Hercule in your browser, then come back here.");

    const close = vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (
      this: HTMLDialogElement,
    ) {
      this.removeAttribute("open");
      setTimeout(() => {
        this.dispatchEvent(new Event("close"));
      }, 30);
    });
    try {
      fireEvent.click(view.getByRole("button", { name: "Cancel" }));
      signInReturn.comeBack("code=c1&state=s1");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(dialog.isConnected).toBe(true);
      expect(readCalls(calls, "POST", FINISH_OAUTH)).toHaveLength(0);
      expect(signInReturn.cancel).toHaveBeenCalledWith({ listenerId: "l-1" });
      await waitForClosed();
      expect(readCalls(calls, "POST", FINISH_OAUTH)).toHaveLength(0);
    } finally {
      close.mockRestore();
    }
  });

  it("ends a listener opened before Esc closed the dialog, and opens nothing when start answers late", async () => {
    let answerStart: (answer: { body: unknown }) => void = () => undefined;
    const { fake, signInReturn, view } = await openSlackSetup({
      [`POST ${START_OAUTH}`]: () =>
        new Promise((resolve) => {
          answerStart = resolve;
        }),
    });
    await userEvent.type(view.getByLabelText("Configuration token"), `${SLACK_TOKEN}{Enter}`);
    await userEvent.keyboard("{Escape}");
    await waitForClosed();
    expect(signInReturn.cancel).toHaveBeenCalledWith({ listenerId: "l-1" });

    answerStart({ body: { authorizationUrl: SLACK_AUTHORIZATION_URL } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fake.openedLinks).toEqual([]);
    expect(signInReturn.wait).not.toHaveBeenCalled();
  });

  it("falls back to pasting the return address when nothing can listen, refusing invalid addresses", async () => {
    let attempts = 0;
    const { calls, view, context } = await openSlackSetup(
      {
        [`POST ${START_OAUTH}`]: () => {
          attempts += 1;
          return {
            body: { authorizationUrl: `https://slack.example/authorize?state=s${attempts}` },
          };
        },
        [`POST ${FINISH_OAUTH}`]: { body: SLACK_CONNECTED },
      },
      buildSignInReturn(false),
    );
    await userEvent.type(view.getByLabelText("Configuration token"), `${SLACK_TOKEN}{Enter}`);
    await view.findByLabelText("Address");

    await userEvent.type(view.getByLabelText("Address"), "not an address");
    await userEvent.click(view.getByRole("button", { name: "Finish" }));
    expect((await view.findByText(/That is not what the browser ended on/)).textContent).toContain(
      "there is no state",
    );
    expect(readCalls(calls, "POST", FINISH_OAUTH)).toHaveLength(0);

    const startBody = readCalls(calls, "POST", START_OAUTH)[0]?.body as { redirectUri: string };
    const pasted = `${startBody.redirectUri}?code=c-s1&state=s1`;
    await userEvent.clear(view.getByLabelText("Address"));
    await userEvent.type(view.getByLabelText("Address"), pasted);
    await userEvent.click(view.getByRole("button", { name: "Finish" }));

    await waitForClosed();
    expect(readCalls(calls, "POST", FINISH_OAUTH).map((call) => call.body)).toEqual([
      { callbackQuery: pasted },
    ]);
    expect(context.queryClient.getMutationCache().getAll()).toHaveLength(0);
  });

  it("reconnects without a token by default, or asks for a new token after Set up the Slack app again", async () => {
    const signInReturn = buildSignInReturn();
    const { calls } = await openConnections(
      {
        [`POST ${START_OAUTH}`]: { body: { authorizationUrl: SLACK_AUTHORIZATION_URL } },
        [`POST ${FINISH_OAUTH}`]: { body: SLACK_CONNECTED },
      },
      () => [NEEDS_REAUTH_SLACK],
      { signInReturn },
    );
    await chooseMenuItem(
      await screen.findByRole("button", { name: "More for Slack · work" }),
      "Reconnect…",
    );
    const view = within(await screen.findByRole("dialog", { name: "Reconnect Slack · work" }));
    expect(view.queryByLabelText("Configuration token")).toBeNull();
    await userEvent.click(view.getByRole("button", { name: "Sign in to Slack again" }));
    await view.findByText("Approve Hercule in your browser, then come back here.");
    expect(readCalls(calls, "POST", START_OAUTH).map((call) => call.body)).toEqual([
      {
        type: "slack/slack",
        connectionId: NEEDS_REAUTH_SLACK.id,
        redirectUri: "http://127.0.0.1:51234/callback",
      },
    ]);

    await userEvent.click(view.getByRole("button", { name: "Cancel" }));
    await waitForClosed();

    await chooseMenuItem(
      await screen.findByRole("button", { name: "More for Slack · work" }),
      "Reconnect…",
    );
    const second = within(await screen.findByRole("dialog", { name: "Reconnect Slack · work" }));
    await userEvent.click(second.getByRole("button", { name: "Set up the Slack app again" }));
    await userEvent.type(second.getByLabelText("Configuration token"), `${SLACK_TOKEN}{Enter}`);
    await second.findByText("Approve Hercule in your browser, then come back here.");
    expect(readCalls(calls, "POST", START_OAUTH).at(-1)?.body).toEqual({
      type: "slack/slack",
      connectionId: NEEDS_REAUTH_SLACK.id,
      redirectUri: "http://127.0.0.1:51234/callback",
      clientValues: { configurationToken: SLACK_TOKEN },
    });
  });

  it("keeps the controller's callback and origin for a shipped client that registered only that", async () => {
    const signInReturn = buildSignInReturn();
    const { calls, fake } = await openConnections(
      { [`POST ${START_OAUTH}`]: { body: { authorizationUrl: "https://linear.example/a" } } },
      () => [],
      { signInReturn },
    );
    const view = within(await openSetup("Linear"));

    await userEvent.click(view.getByRole("button", { name: "Sign in with Linear" }));

    await view.findByText("Finish in your browser");
    expect(readCalls(calls, "POST", START_OAUTH).map((call) => call.body)).toEqual([
      { type: "linear/linear", origin: "http://controller.test" },
    ]);
    expect(signInReturn.listen).not.toHaveBeenCalled();
    expect(fake.openedLinks).toEqual(["https://linear.example/a"]);
  });
});

describe("a setup this version cannot run", () => {
  it("explains pairing and unknown setup steps", async () => {
    await openConnections();
    const chatter = within(await openSetup("Chatter"));
    expect(chatter.getByText("Pairing a chat account is not built yet.")).toBeTruthy();
    await userEvent.click(chatter.getByRole("button", { name: "Close" }));
    await waitForClosed();

    const pigeon = within(await openSetup("Pigeon Post"));
    expect(
      pigeon.getByText(
        "Setting up Pigeon Post takes a step this version of Hercule does not know.",
      ),
    ).toBeTruthy();
  });
});
