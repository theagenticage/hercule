/**
 * Tests for the Connections screen: what it shows about the accounts Hercule
 * acts through, and what it sends when the user sets one up.
 *
 * Everything the screen offers comes from the plugin catalog: the types, their
 * setup steps, their fields and their per-connection settings form. Nothing
 * about GitHub, Gmail or any other account is hard-coded in the web app, so the
 * fixtures below are types that no plugin in this repository declares. If the
 * screen still shows them, it must be reading the catalog.
 *
 * A credential value is sent in a request and never returned: the connection
 * record holds only references to it. So a row has no value to leak, and the
 * assertions below check what was sent, not what came back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  buildErrorBody,
  expectInDocumentOrder,
  readPageText,
  renderApp,
  stubApi,
  type Answer,
  type Handler,
} from "../../app/testing";

interface Contribution {
  readonly extensionPoint: string;
  readonly id: string;
  readonly definition: unknown;
}

/** The Intake settings of a plugin that declares no event kinds and no signal kinds. */
const NO_INTAKE = { eventKinds: [], signalKinds: [] };

interface Plugin {
  readonly id: string;
  readonly displayName: string;
  readonly hostApi: number;
  readonly capabilities: readonly string[];
  readonly enabled: boolean;
  readonly status: unknown;
  readonly config: unknown;
  readonly contributions: readonly Contribution[];
  readonly intake: unknown;
  readonly entityKinds: readonly unknown[];
}

interface Connection {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly displayName: string;
  readonly status: string;
  readonly statusDetail?: string;
  readonly warning?: string;
  readonly labels: readonly string[];
  readonly config: Record<string, unknown>;
  readonly feedIntervals: Record<string, number>;
  readonly credentials: readonly { readonly name: string; readonly rotatedAt?: string }[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

const CHECKLIST = "Make a token with the repo scope, then paste it below.";

/** A type with a credentials flow: a checklist, one pasted field, and its own settings. */
const PAPER_TYPE = {
  type: "paper-trail/paper",
  displayName: "Paper Trail",
  setup: [
    { kind: "checklist", markdown: CHECKLIST },
    {
      kind: "credentials",
      fields: [
        { name: "token", label: "Access token", help: "Paper Trail calls this an API key." },
      ],
    },
  ],
  configSchema: {
    type: "object",
    properties: {
      folder: { type: "string", title: "Folder" },
      tags: { type: "array", items: { type: "string" }, title: "Tags" },
    },
    required: [],
    additionalProperties: false,
  },
};

/** A type with a redirect flow: nothing to paste, and no settings of its own. */
const SKY_TYPE = {
  type: "skyline/mail",
  displayName: "Skyline",
  setup: [{ kind: "oauth" }],
  oauth: {
    authorizationUrl: "https://skyline.test/oauth/authorize",
    tokenUrl: "https://skyline.test/oauth/token",
    scopes: ["mail.read"],
  },
};

/** A type with a pairing flow, which the web app does not support yet. */
const CHATTER_TYPE = {
  type: "chatterbox/chatter",
  displayName: "Chatterbox",
  setup: [{ kind: "pairing" }],
};

/**
 * A type with two flows: a device flow first, which it prefers, and a pasted
 * token as the alternative.
 */
const GLASS_TYPE = {
  type: "glasshouse/glass",
  displayName: "Glasshouse",
  setup: [
    { kind: "device" },
    { kind: "credentials", fields: [{ name: "token", label: "Personal access token" }] },
  ],
  device: {
    clientId: "glass-client",
    deviceCodeUrl: "https://glasshouse.test/login/device/code",
    tokenUrl: "https://glasshouse.test/login/oauth/access_token",
    scopes: ["repo"],
  },
};

const buildPlugin = (id: string, definition: { type: string; displayName: string }): Plugin => ({
  id,
  // The plugin's name differs from its type's name, so a row shows both: the
  // type's display name, and the plugin under it. A plugin named like its type
  // is left out, which one test below checks.
  displayName: `${id} plugin`,
  hostApi: 1,
  capabilities: ["connections"],
  enabled: true,
  status: { _tag: "active" },
  config: {},
  contributions: [{ extensionPoint: "connection-type", id: definition.type, definition }],
  intake: NO_INTAKE,
  entityKinds: [],
});

/** A plugin that is installed but contributes no connection type. */
const BYSTANDER: Plugin = {
  id: "quiet-sink",
  displayName: "Quiet Sink",
  hostApi: 1,
  capabilities: ["harnesses"],
  enabled: true,
  status: { _tag: "active" },
  config: {},
  contributions: [{ extensionPoint: "harness", id: "acme", definition: {} }],
  intake: NO_INTAKE,
  entityKinds: [],
};

/**
 * The Glasshouse plugin's event source, which polls two feeds for every
 * Glasshouse connection: `repos`, with a minimum below its default, and
 * `check_runs`, whose default is also its minimum.
 */
const GLASS_EVENTS: Contribution = {
  extensionPoint: "event-source",
  id: "glasshouse/glass-events",
  definition: {
    connectionType: GLASS_TYPE.type,
    kinds: {},
    feeds: {
      repos: { defaultIntervalSeconds: 120, minIntervalSeconds: 60 },
      check_runs: { defaultIntervalSeconds: 60 },
    },
  },
};

const GLASSHOUSE = buildPlugin("glasshouse", GLASS_TYPE);

const CATALOG: readonly Plugin[] = [
  buildPlugin("paper-trail", PAPER_TYPE),
  buildPlugin("skyline", SKY_TYPE),
  buildPlugin("chatterbox", CHATTER_TYPE),
  { ...GLASSHOUSE, contributions: [...GLASSHOUSE.contributions, GLASS_EVENTS] },
  BYSTANDER,
];

const PAPER: Connection = {
  id: "0199c0ff-aaaa-7000-8000-000000000001",
  type: "paper-trail/paper",
  label: "work",
  displayName: "acct:paper-work",
  status: "connected",
  labels: ["Code", "Ops"],
  config: { folder: "inbox" },
  feedIntervals: {},
  credentials: [{ name: "token", rotatedAt: "2026-09-11T17:21:00.000Z" }],
  createdAt: "2026-09-01T08:15:00.000Z",
  updatedAt: "2026-09-11T17:21:00.000Z",
};

const SKY: Connection = {
  id: "0199c0ff-bbbb-7000-8000-000000000002",
  type: "skyline/mail",
  label: "personal",
  displayName: "rogier@skyline.test",
  status: "needs-reauth",
  statusDetail: "the refresh token was rejected",
  labels: ["Business"],
  config: {},
  feedIntervals: {},
  credentials: [{ name: "oauth.tokens" }],
  createdAt: "2026-09-02T09:30:00.000Z",
  updatedAt: "2026-09-12T07:05:00.000Z",
};

const GLASS: Connection = {
  id: "0199c0ff-dddd-7000-8000-000000000004",
  type: "glasshouse/glass",
  label: "work",
  displayName: "octo-glass",
  status: "connected",
  labels: ["Code"],
  config: {},
  feedIntervals: {},
  credentials: [{ name: "oauth.tokens" }],
  createdAt: "2026-10-02T08:15:00.000Z",
  updatedAt: "2026-10-02T08:15:00.000Z",
};

/** A connection the user never named or gave a topic, so it is named after its account. */
const UNNAMED: Connection = {
  id: "0199c0ff-eeee-7000-8000-000000000005",
  type: "glasshouse/glass",
  label: "octo-glass",
  displayName: "octo-glass",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [{ name: "oauth.tokens" }],
  createdAt: "2026-10-02T08:15:00.000Z",
  updatedAt: "2026-10-02T08:15:00.000Z",
};

/** Builds a stub controller that returns `connections` and the catalog above. */
const buildController = (
  connections: () => readonly Connection[],
  extra: Readonly<Record<string, Handler>> = {},
): Readonly<Record<string, Handler>> => ({
  "GET /api/v1/setup": { body: { complete: true } },
  "GET /api/v1/settings": {
    body: {
      controller: {},
      user: {
        "onboarding.completedSteps": ["timezone", "assistant"],
        timezone: "Europe/Amsterdam",
      },
    },
  },
  "GET /api/v1/plugins": { body: CATALOG },
  "GET /api/v1/connections": () => ({ body: { items: connections() } }),
  // No plugin of the catalog offers an MCP server, so no row has agent tools.
  "GET /api/v1/mcp-servers": { body: { items: [] } },
  ...extra,
});

const openApp = async (
  connections: readonly Connection[],
  extra: Readonly<Record<string, Handler>> = {},
  path = "/connections",
) => {
  const held = [...connections];
  const api = stubApi(buildController(() => held, extra));
  const app = await renderApp({ path, api: api.fetch, token: "held" });
  return {
    ...app,
    api,
    /** Replaces the connections the controller returns from now on, as a write would. */
    hold: (next: readonly Connection[]) => {
      held.splice(0, held.length, ...next);
    },
  };
};

/**
 * Returns the writes this screen made, in order. The shell opens a live
 * connection on every screen and fetches a ticket for it with a POST. This
 * screen did not make that request, so it is left out.
 */
const listWrites = (api: {
  readonly calls: readonly { method: string; path: string; body: unknown }[];
}) => api.calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/auth/ws-ticket"));

const countConnectionReads = (api: { readonly calls: readonly { path: string }[] }) =>
  api.calls.filter((call) => call.path === "/api/v1/connections").length;

/** Returns the nearest ancestor of `inner` that contains a button named `name`. */
const findGroupOffering = (inner: HTMLElement, name: string): HTMLElement => {
  let group: HTMLElement | null = inner.parentElement;
  while (group !== null && within(group).queryByRole("button", { name }) === null) {
    group = group.parentElement;
  }
  if (group === null) throw new Error(`nothing around ${readPageText(inner)} offers ${name}`);
  return group;
};

/**
 * Finds the row of one connection, starting from its account name. The
 * account is on the line under the name, or is the name itself when the
 * connection is named after it, so the row is found as the list item around it.
 */
const findConnectionRow = async (connection: Connection): Promise<HTMLElement> => {
  const row = (await screen.findByText(connection.displayName)).closest("li");
  if (row === null) throw new Error(`${connection.displayName} is in no row`);
  return row;
};

/** Finds the offer row of one catalogued type. */
const findTypeOffer = async (displayName: string): Promise<HTMLElement> =>
  findGroupOffering(await screen.findByText(displayName), "Connect");

/** Returns the setup or settings form that holds the field labelled `label`. */
const getFormWithField = (label: string | RegExp): HTMLElement => {
  const form = screen.getByLabelText(label).closest("form");
  if (form === null) throw new Error(`the field ${String(label)} is in no form`);
  return form;
};

/** Returns the suggestions in the datalist of the input labelled `label`. */
const readSuggestions = (label: string): readonly string[] => {
  const input = screen.getByLabelText<HTMLInputElement>(label);
  const id = input.getAttribute("list");
  const list = id === null ? null : document.getElementById(id);
  if (list === null) throw new Error(`${label} offers no suggestions`);
  return [...list.querySelectorAll("option")].map((option) => option.value);
};

/** Checks that the open setup form asks for neither a name nor a topic. */
const expectNoNameOrTopic = (): void => {
  expect(screen.queryByLabelText("Name")).toBeNull();
  expect(screen.queryByLabelText("Topic")).toBeNull();
};

/**
 * Checks that `message` is shown in the same group as `field`, and not in a
 * group that also holds `other`.
 */
const expectMessageAtField = (
  message: string,
  field: HTMLElement,
  other: HTMLElement | null,
): void => {
  const shown = screen.getByText(new RegExp(message));
  let group: HTMLElement = shown;
  while (group.parentElement !== null && !group.contains(field)) {
    group = group.parentElement;
  }
  expect(group.contains(field)).toBe(true);
  if (other !== null) expect(group.contains(other)).toBe(false);
};

const buildRefusal = (message: string, issues: readonly { path: string[]; message: string }[]) => ({
  status: 400,
  body: { error: { code: "validation", message, details: { issues } } },
});

describe("Connections", () => {
  it("offers every catalogued type when nothing is connected, and nothing else", async () => {
    await openApp([]);

    expect(readPageText()).toContain("Nothing connected yet.");
    expect(readPageText()).toContain(
      "Connections are the accounts Hercule reads and speaks through.",
    );

    for (const displayName of ["Paper Trail", "Skyline", "Chatterbox", "Glasshouse"]) {
      const offer = await findTypeOffer(displayName);
      expect(within(offer).getByRole("button", { name: "Connect" }).hasAttribute("disabled")).toBe(
        false,
      );
    }
    // The rows come only from the catalog: no row for a plugin that contributes
    // to another extension point, and no hard-coded account name.
    const offered = screen
      .getAllByRole("button", { name: "Connect" })
      .map((connect) =>
        readPageText(findGroupOffering(connect, "Connect").querySelector<HTMLElement>("b")),
      );
    expect(offered).toEqual(["Paper Trail", "Skyline", "Chatterbox", "Glasshouse"]);
    // Each name has the plugin that declares the type under it, because two
    // plugins may declare the same type name.
    expect(readPageText(await findTypeOffer("Paper Trail"))).toContain("paper-trail plugin");
    expect(readPageText(await findTypeOffer("Skyline"))).toContain("skyline plugin");
  });

  it("shows two plugins that declare the same type name as two rows, each with its plugin", async () => {
    const buildGmailPlugin = (id: string): Plugin => ({
      ...buildPlugin(id, { type: `${id}/gmail`, displayName: "Gmail" }),
      contributions: [
        {
          extensionPoint: "connection-type",
          id: `${id}/gmail`,
          definition: {
            type: `${id}/gmail`,
            displayName: "Gmail",
            setup: [{ kind: "credentials", fields: [{ name: "token", label: "Access token" }] }],
          },
        },
      ],
    });
    const api = stubApi({
      ...buildController(() => []),
      "GET /api/v1/plugins": { body: [buildGmailPlugin("first"), buildGmailPlugin("second")] },
    });
    await renderApp({ path: "/connections", api: api.fetch, token: "held" });

    const rows = (await screen.findAllByRole("button", { name: "Connect" })).map((connect) =>
      readPageText(findGroupOffering(connect, "Connect")),
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Gmail");
    expect(rows[1]).toContain("Gmail");
    expect(rows[0]).toContain("first plugin");
    expect(rows[1]).toContain("second plugin");
  });

  it("shows each connection's account, status and topic", async () => {
    await openApp([PAPER, SKY]);

    const paper = readPageText(await findConnectionRow(PAPER));
    expect(paper).toContain("Paper Trail");
    expect(paper).toContain("work");
    expect(paper).toContain("acct:paper-work");
    expect(paper).toMatch(/connected/i);
    expect(paper).toContain("Code");
    expect(paper).toContain("paper-trail plugin");

    const sky = readPageText(await findConnectionRow(SKY));
    expect(sky).toContain("Skyline");
    expect(sky).toContain("personal");
    expect(sky).toContain("rogier@skyline.test");
    expect(sky).toMatch(/needs.reauth/i);
    expect(sky).toContain("the refresh token was rejected");
    expect(sky).toContain("Business");
  });

  it("fetches the list again when a connection changes elsewhere", async () => {
    const { api, live, hold } = await openApp([PAPER]);
    await waitFor(() => {
      expect(live.topics()).toContain("connection");
    });
    const before = countConnectionReads(api);

    hold([PAPER, SKY]);
    act(() => {
      live.push("connection", { _tag: "invalidate", ids: [SKY.id], kind: "created" });
    });

    expect(await screen.findByText(SKY.displayName)).toBeDefined();
    expect(countConnectionReads(api)).toBeGreaterThan(before);
  });
});

describe("Connections > setting up a connection", () => {
  const created: Connection = { ...PAPER, id: "0199c0ff-cccc-7000-8000-000000000003" };

  it("sends only the credential, and shows the new connection", async () => {
    const user = userEvent.setup();
    const { api, hold } = await openApp([], {
      "POST /api/v1/connections": { status: 201, body: created },
    });

    await user.click(
      within(await findTypeOffer("Paper Trail")).getByRole("button", { name: "Connect" }),
    );
    await user.type(screen.getByLabelText("Access token"), "pt-secret-9931");
    hold([created]);
    // Cancel comes before Connect.
    const form = getFormWithField("Access token");
    const connect = within(form).getByRole("button", { name: "Connect" });
    expectInDocumentOrder([within(form).getByRole("button", { name: "Cancel" }), connect]);
    await user.click(connect);

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]).toMatchObject({ method: "POST", path: "/api/v1/connections" });
    expect(listWrites(api)[0]?.body).toEqual({
      type: "paper-trail/paper",
      credentials: { token: "pt-secret-9931" },
    });

    // The setup form is closed, and the new connection's row is on the page.
    await waitFor(() => {
      expect(screen.queryByLabelText("Access token")).toBeNull();
    });
    expect(readPageText(await findConnectionRow(created))).toContain("acct:paper-work");
  });

  it("shows a rejected credential's error under that field", async () => {
    const user = userEvent.setup();
    const complaint = "Paper Trail rejected that token";
    await openApp([], {
      "POST /api/v1/connections": buildRefusal("the credentials were refused", [
        { path: ["credentials", "token"], message: complaint },
      ]),
    });

    await user.click(
      within(await findTypeOffer("Paper Trail")).getByRole("button", { name: "Connect" }),
    );
    await user.type(screen.getByLabelText("Access token"), "pt-secret-9931");
    await user.click(
      within(getFormWithField("Access token")).getByRole("button", { name: "Connect" }),
    );

    await screen.findByText(new RegExp(complaint));
    expectMessageAtField(
      complaint,
      screen.getByLabelText("Access token"),
      screen.getByRole("button", { name: "Connect" }),
    );
  });

  it("says pairing is not built yet instead of showing a form", async () => {
    const user = userEvent.setup();
    await openApp([]);

    await user.click(
      within(await findTypeOffer("Chatterbox")).getByRole("button", { name: "Connect" }),
    );

    expect(readPageText()).toContain("not built yet");
  });
});

describe("Connections > a redirect flow", () => {
  const AUTHORIZATION_URL =
    "https://skyline.test/oauth/authorize?client_id=sky&state=s-1&code_challenge=c-1";

  /**
   * Replaces `window.location` with one whose `assign` is a mock, and returns
   * that mock. jsdom does not navigate.
   */
  const watchNavigation = (): ReturnType<typeof vi.fn> => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, origin: window.location.origin, assign });
    return assign;
  };

  it("shows the redirect URI to register, and sends the browser to the provider", async () => {
    const user = userEvent.setup();
    const assign = watchNavigation();
    const { api } = await openApp([], {
      "POST /api/v1/oauth/start": { body: { authorizationUrl: AUTHORIZATION_URL } },
    });

    await user.click(
      within(await findTypeOffer("Skyline")).getByRole("button", { name: "Connect" }),
    );

    expect(readPageText()).toContain("You sign in to Skyline in your browser.");
    expect(readPageText()).toContain("Register this redirect URI with Skyline:");
    expect(readPageText()).toContain(`${window.location.origin}/oauth/callback`);
    expectNoNameOrTopic();

    // The offers are gone while the form is open, so its button is the only Connect.
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]).toMatchObject({ method: "POST", path: "/api/v1/oauth/start" });
    expect(listWrites(api)[0]?.body).toEqual({
      type: "skyline/mail",
      origin: window.location.origin,
    });
    await waitFor(() => {
      expect(assign.mock.calls).toEqual([[AUTHORIZATION_URL]]);
    });
    vi.unstubAllGlobals();
  });

  it("shows no redirect URI for a client the plugin ships, and the refusal as the controller wrote it", async () => {
    const user = userEvent.setup();
    const reason =
      "Signing in with Skyline works only at http://127.0.0.1:4937, not at " +
      "http://elsewhere.test. Open Hercule at that address to sign in with Skyline.";
    const shippedType = {
      ...SKY_TYPE,
      oauth: {
        ...SKY_TYPE.oauth,
        publicClient: { clientId: "sky", redirectUris: ["http://127.0.0.1:4937/oauth/callback"] },
      },
    };
    const shipped = buildPlugin("skyline", shippedType);
    const { api } = await openApp([], {
      "GET /api/v1/plugins": { body: [shipped] },
      "POST /api/v1/oauth/start": {
        status: 409,
        body: { error: { code: "invalid_state", message: reason } },
      },
    });

    await user.click(
      within(await findTypeOffer("Skyline")).getByRole("button", { name: "Connect" }),
    );

    expect(readPageText()).toContain("You sign in to Skyline in your browser.");
    expect(readPageText()).not.toContain("redirect URI");
    expect(readPageText()).not.toContain("/oauth/callback");

    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText(reason)).toBeTruthy();
    expect(listWrites(api)).toHaveLength(1);
  });

  it("shows a success notice after a redirect that worked", async () => {
    await openApp([PAPER], {}, "/connections?oauth=ok");

    expect(readPageText(await screen.findByRole("status"))).toMatch(/connected/i);
  });
});

describe("Connections > a redirect flow that returns to the user's machine", () => {
  const TOKEN = "not-a-real-configuration-token-1";

  /** A type whose client is created at setup, and whose provider accepts a loopback return only. */
  const CHATSY_TYPE = {
    type: "chatsy/chat",
    displayName: "Chatsy",
    setup: [
      {
        kind: "checklist",
        markdown:
          "Chatsy adds a small app.\n\n1. Open [chatsy.test/apps](https://chatsy.test/apps).",
      },
      { kind: "oauth" },
    ],
    oauth: {
      authorizationUrl: "https://chatsy.test/authorize",
      tokenUrl: "https://chatsy.test/token",
      scopes: [],
      publicClient: {
        createdAtSetup: {
          fields: [
            {
              name: "configurationToken",
              label: "Configuration token",
              help: "Used once to create the app, and not kept.",
            },
          ],
        },
        redirectUris: ["http://127.0.0.1/oauth/callback", "http://127.0.0.1/callback"],
      },
    },
  };
  /** The same type, whose checklist tries to load an image, embed HTML and link to a script. */
  const PIXEL_TYPE = {
    ...CHATSY_TYPE,
    type: "pixelsy/pixel",
    displayName: "Pixelsy",
    setup: [
      {
        kind: "checklist",
        markdown: [
          "Read this first.",
          "",
          "![the Generate Token button](https://tracker.test/pixel.png)",
          "",
          '<img src="https://tracker.test/embedded.png"> and [a script](javascript:alert(1)).',
          "",
          "1. Open [the page](https://chatsy.test/apps).",
        ].join("\n"),
      },
      { kind: "oauth" },
    ],
  };
  /** The same type again, whose field is named like a property every object inherits. */
  const ODD_TYPE = {
    ...CHATSY_TYPE,
    type: "oddsy/odd",
    displayName: "Oddsy",
    oauth: {
      ...CHATSY_TYPE.oauth,
      publicClient: {
        ...CHATSY_TYPE.oauth.publicClient,
        createdAtSetup: { fields: [{ name: "__proto__", label: "Odd token" }] },
      },
    },
  };
  const CHATSY: Connection = {
    ...SKY,
    id: "0199c0ff-dddd-7000-8000-000000000004",
    type: "chatsy/chat",
    displayName: "acme · rogier",
  };
  const LOOPBACK_ADDRESS = /^http:\/\/127\.0\.0\.1:\d+\/callback$/;

  /** Answers each start with the provider's page of its own state, as the controller does. */
  const answerStarts = () => {
    let attempts = 0;
    return (): Answer => {
      attempts += 1;
      return { body: { authorizationUrl: `https://chatsy.test/authorize?state=s-${attempts}` } };
    };
  };
  /** Returns the start payload of the `attempt`th start. */
  const readStart = (
    api: { readonly calls: readonly { method: string; path: string; body: unknown }[] },
    attempt: number,
  ): Record<string, unknown> =>
    api.calls.filter((call) => call.path === "/api/v1/oauth/start")[attempt - 1]?.body as Record<
      string,
      unknown
    >;
  /** Returns the address the browser ends on for the `attempt`th start: its redirect URI, and its state. */
  const buildReturnAddress = (
    api: { readonly calls: readonly { method: string; path: string; body: unknown }[] },
    attempt: number,
  ): string =>
    `${String(readStart(api, attempt)["redirectUri"])}?code=c-${attempt}&state=s-${attempt}`;
  const withoutRedirectUri = (body: unknown): unknown =>
    Object.fromEntries(
      Object.entries(body as Record<string, unknown>).filter(([key]) => key !== "redirectUri"),
    );

  const openChatsy = (
    connections: readonly Connection[],
    extra: Readonly<Record<string, Handler>> = {},
  ) =>
    openApp(connections, {
      "GET /api/v1/plugins": {
        body: [
          ...CATALOG,
          buildPlugin("chatsy", CHATSY_TYPE),
          buildPlugin("pixelsy", PIXEL_TYPE),
          buildPlugin("oddsy", ODD_TYPE),
        ],
      },
      "POST /api/v1/oauth/start": answerStarts(),
      ...extra,
    });

  /** Opens Chatsy's form, pastes the token and presses Continue. Returns the user. */
  const startChatsy = async (token = TOKEN) => {
    const user = userEvent.setup();
    await user.click(
      within(await findTypeOffer("Chatsy")).getByRole("button", { name: "Connect" }),
    );
    await user.type(screen.getByLabelText("Configuration token"), token);
    await user.click(screen.getByRole("button", { name: "Continue in Chatsy" }));
    return user;
  };

  it("asks for the token, starts with a loopback address, and shows where to paste the address the browser ends on", async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    vi.stubGlobal("open", open);
    const { api } = await openChatsy([]);

    await user.click(
      within(await findTypeOffer("Chatsy")).getByRole("button", { name: "Connect" }),
    );
    expect(screen.getByRole<HTMLAnchorElement>("link", { name: "chatsy.test/apps" }).href).toBe(
      "https://chatsy.test/apps",
    );
    expect(readPageText()).not.toContain("You sign in to Chatsy in your browser.");
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Continue in Chatsy" });
    expect(button.disabled).toBe(true);
    const field = screen.getByLabelText<HTMLInputElement>("Configuration token");
    expect(field.type).toBe("password");
    await user.type(field, TOKEN);
    await user.click(button);

    await screen.findByText(/After you approve, your browser shows a page that does not load/);
    const [write] = listWrites(api);
    expect(write).toMatchObject({ method: "POST", path: "/api/v1/oauth/start" });
    expect(withoutRedirectUri(write?.body)).toEqual({
      type: "chatsy/chat",
      clientValues: { configurationToken: TOKEN },
    });
    expect(String(readStart(api, 1)["redirectUri"])).toMatch(LOOPBACK_ADDRESS);
    expect(open).toHaveBeenCalledWith(
      "https://chatsy.test/authorize?state=s-1",
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.getByRole<HTMLAnchorElement>("link", { name: "Open Chatsy" }).href).toBe(
      "https://chatsy.test/authorize?state=s-1",
    );
    // Chatsy has the token now, so the page no longer holds it.
    expect(readPageText()).not.toContain(TOKEN);
    // The address field takes the focus, so the user can paste at once.
    expect(document.activeElement).toBe(screen.getByLabelText("Address"));
    vi.unstubAllGlobals();
  });

  it("finishes with the pasted address, and refuses text that is not an address before sending it", async () => {
    vi.stubGlobal("open", vi.fn());
    const { api } = await openChatsy([], {
      "POST /api/v1/oauth/finish": { body: { ...CHATSY, status: "connected" } },
    });
    const user = await startChatsy();
    const address = await screen.findByLabelText("Address");

    await user.type(address, "not an address");
    await user.click(screen.getByRole("button", { name: "Finish" }));
    expect(await screen.findByText(/That is not what the browser ended on/)).toBeTruthy();
    expect(listWrites(api)).toHaveLength(1);

    await user.clear(address);
    await user.type(address, buildReturnAddress(api, 1));
    await user.click(screen.getByRole("button", { name: "Finish" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(2);
    });
    expect(listWrites(api)[1]).toMatchObject({ method: "POST", path: "/api/v1/oauth/finish" });
    expect(listWrites(api)[1]?.body).toEqual({ callbackQuery: buildReturnAddress(api, 1) });
    await waitFor(() => {
      expect(screen.queryByLabelText("Address")).toBeNull();
    });
    vi.unstubAllGlobals();
  });

  it("keeps the pasted address in the field when the controller cannot be reached, and sends it again on Finish", async () => {
    vi.stubGlobal("open", vi.fn());
    let attempts = 0;
    const { api } = await openChatsy([], {
      "POST /api/v1/oauth/finish": () => {
        attempts += 1;
        if (attempts === 1) throw new Error("The network is down.");
        return { body: { ...CHATSY, status: "connected" } };
      },
    });
    const user = await startChatsy();
    const address = await screen.findByLabelText<HTMLInputElement>("Address");
    await user.type(address, buildReturnAddress(api, 1));
    await user.click(screen.getByRole("button", { name: "Finish" }));

    expect(
      await screen.findByText(
        "The controller could not be reached, so the sign-in is not finished. Try again.",
      ),
    ).toBeTruthy();
    expect(address.value).toBe(buildReturnAddress(api, 1));
    expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Finish" }));

    await waitFor(() => {
      expect(screen.queryByLabelText("Address")).toBeNull();
    });
    const finishes = listWrites(api).filter((write) => write.path.endsWith("/finish"));
    expect(finishes.map((write) => write.body)).toEqual([
      { callbackQuery: buildReturnAddress(api, 1) },
      { callbackQuery: buildReturnAddress(api, 1) },
    ]);
    vi.unstubAllGlobals();
  });

  it("refuses the address of another sign-in, so the controller does not complete that one in its place", async () => {
    vi.stubGlobal("open", vi.fn());
    const { api } = await openChatsy([], {
      "POST /api/v1/oauth/finish": {
        status: 409,
        body: buildErrorBody("invalid_state", "Chatsy refused the code."),
      },
    });
    // Attempt 1 ends in a refusal, so the user starts again.
    const user = await startChatsy();
    await user.type(await screen.findByLabelText("Address"), buildReturnAddress(api, 1));
    await user.click(screen.getByRole("button", { name: "Finish" }));
    await user.click(await screen.findByRole("button", { name: "Start again" }));
    await user.type(
      screen.getByLabelText("Configuration token"),
      "not-a-real-configuration-token-2",
    );
    await user.click(screen.getByRole("button", { name: "Continue in Chatsy" }));
    const second = await screen.findByLabelText("Address");
    expect(readStart(api, 2)).toBeTruthy();
    expect(listWrites(api).filter((write) => write.path.endsWith("/finish"))).toHaveLength(1);

    // The address of attempt 1 belongs to the sign-in that ended.
    await user.type(second, buildReturnAddress(api, 1));
    await user.click(screen.getByRole("button", { name: "Finish" }));

    expect(
      await screen.findByText(
        "This address is from another sign-in: paste the address the browser ended on for this one.",
      ),
    ).toBeTruthy();
    expect(listWrites(api).filter((write) => write.path.endsWith("/finish"))).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("shows why the controller refused the sign-in, focuses Start again, and starts again at an empty token field", async () => {
    vi.stubGlobal("open", vi.fn());
    const { api } = await openChatsy([], {
      "POST /api/v1/oauth/finish": {
        status: 409,
        body: buildErrorBody("invalid_state", "Chatsy refused the code."),
      },
    });
    const user = await startChatsy();
    await user.type(await screen.findByLabelText("Address"), buildReturnAddress(api, 1));
    await user.click(screen.getByRole("button", { name: "Finish" }));

    expect(await screen.findByText("Chatsy refused the code.")).toBeTruthy();
    // The button that was pressed is gone, so the focus moves to the way on.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Start again" }));
    await user.click(screen.getByRole("button", { name: "Start again" }));
    expect(screen.getByLabelText<HTMLInputElement>("Configuration token").value).toBe("");
    vi.unstubAllGlobals();
  });

  it("signs in again on a reconnect with no token, and asks for one after Set up the app again, with the focus in its field", async () => {
    vi.stubGlobal("open", vi.fn());
    const { api } = await openChatsy([CHATSY]);
    const user = userEvent.setup();

    const row = await findConnectionRow(CHATSY);
    await user.click(within(row).getByRole("button", { name: "Reconnect" }));
    expect(screen.queryByLabelText("Configuration token")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Sign in to Chatsy again" }));
    await screen.findByLabelText("Address");
    expect(withoutRedirectUri(readStart(api, 1))).toEqual({
      type: "chatsy/chat",
      connectionId: CHATSY.id,
    });
    expect(String(readStart(api, 1)["redirectUri"])).toMatch(LOOPBACK_ADDRESS);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(
      within(await findConnectionRow(CHATSY)).getByRole("button", { name: "Reconnect" }),
    );
    await user.click(screen.getByRole("button", { name: "Set up the Chatsy app again" }));
    expect(readPageText()).toContain("Use this when the app named Hercule was deleted in Chatsy.");
    // The button that was pressed is gone, so the focus moves to the field that took its place.
    expect(document.activeElement).toBe(screen.getByLabelText("Configuration token"));
    await user.type(screen.getByLabelText("Configuration token"), TOKEN);
    await user.click(screen.getByRole("button", { name: "Continue in Chatsy" }));
    await screen.findByLabelText("Address");
    expect(readStart(api, 2)).toMatchObject({
      connectionId: CHATSY.id,
      clientValues: { configurationToken: TOKEN },
    });
    vi.unstubAllGlobals();
  });
});

describe("Connections > reconnecting and removing", () => {
  const STALE: Connection = { ...PAPER, status: "needs-reauth", statusDetail: "token revoked" };

  it("sends a fresh pasted credential for an existing connection", async () => {
    const user = userEvent.setup();
    const { api } = await openApp([STALE], {
      [`POST /api/v1/connections/${STALE.id}/credentials`]: { body: PAPER },
    });

    await user.click(
      within(await findConnectionRow(STALE)).getByRole("button", { name: "Reconnect" }),
    );
    expect(readPageText()).toContain("Reconnect Paper Trail");
    expectNoNameOrTopic();
    await user.type(await screen.findByLabelText("Access token"), "pt-secret-fresh");
    await user.click(
      within(getFormWithField("Access token")).getByRole("button", { name: "Connect" }),
    );

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]).toMatchObject({
      method: "POST",
      path: `/api/v1/connections/${STALE.id}/credentials`,
    });
    expect(listWrites(api)[0]?.body).toEqual({
      credentials: { token: "pt-secret-fresh" },
    });
  });

  it("starts a redirect flow for an existing connection", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("location", {
      ...window.location,
      origin: window.location.origin,
      assign: vi.fn(),
    });
    const { api } = await openApp([SKY], {
      "POST /api/v1/oauth/start": { body: { authorizationUrl: "https://skyline.test/again" } },
    });

    const row = await findConnectionRow(SKY);
    await user.click(within(row).getByRole("button", { name: "Reconnect" }));
    // The connection keeps its name and topic, so a reconnect does not ask for them.
    expectNoNameOrTopic();
    await user.click(within(row).getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]).toMatchObject({ method: "POST", path: "/api/v1/oauth/start" });
    expect(listWrites(api)[0]?.body).toEqual({
      type: "skyline/mail",
      origin: window.location.origin,
      connectionId: SKY.id,
    });
    vi.unstubAllGlobals();
  });

  it("asks for confirmation, then removes the connection", async () => {
    const user = userEvent.setup();
    const { api, hold } = await openApp([PAPER, SKY], {
      [`DELETE /api/v1/connections/${SKY.id}`]: { body: {} },
    });

    const row = await findConnectionRow(SKY);
    await user.click(within(row).getByRole("button", { name: "Delete" }));

    expect(listWrites(api)).toEqual([]);
    // Hercule cannot take back a credential it was given, so the user is told.
    expect(readPageText(row)).toContain(
      "Hercule forgets its credentials but does not revoke them at Skyline.",
    );
    // Cancel comes before Confirm.
    const confirm = within(row).getByRole("button", { name: "Confirm" });
    expectInDocumentOrder([within(row).getByRole("button", { name: "Cancel" }), confirm]);

    hold([PAPER]);
    await user.click(confirm);

    await waitFor(() => {
      expect(listWrites(api).map((call) => `${call.method} ${call.path}`)).toEqual([
        `DELETE /api/v1/connections/${SKY.id}`,
      ]);
    });
    await waitFor(() => {
      expect(screen.queryByText(SKY.displayName)).toBeNull();
    });
    expect(screen.getByText(PAPER.displayName)).toBeDefined();
  });
});

describe("Connections > configuring a connection", () => {
  it("shows the type's own settings beside the name and the topic", async () => {
    const user = userEvent.setup();
    const { api } = await openApp([PAPER], {
      [`PATCH /api/v1/connections/${PAPER.id}`]: { body: PAPER },
    });

    await user.click(
      within(await findConnectionRow(PAPER)).getByRole("button", { name: "Configure" }),
    );

    expect(screen.getByLabelText<HTMLInputElement>(/folder/i).value).toBe("inbox");
    // The schema has no title, so its settings sit under the generic heading.
    expect(
      within(screen.getByRole("group", { name: "Configuration" })).getByLabelText(/folder/i),
    ).toBe(screen.getByLabelText(/folder/i));
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("work");
    expect(screen.getByLabelText<HTMLInputElement>("Topic").value).toBe("Code");
    expect(readSuggestions("Topic")).toEqual(
      expect.arrayContaining(["Code", "Business", "Personal", "Ops"]),
    );

    await user.clear(screen.getByLabelText(/folder/i));
    await user.type(screen.getByLabelText(/folder/i), "archive");
    const form = getFormWithField("Name");
    const save = within(form).getByRole("button", { name: "Save" });
    expectInDocumentOrder([within(form).getByRole("button", { name: "Cancel" }), save]);
    await user.click(save);

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]).toMatchObject({
      method: "PATCH",
      path: `/api/v1/connections/${PAPER.id}`,
    });
    // The topic was not touched, so no topics are sent, and the connection
    // keeps both `Code` and `Ops`.
    expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
      label: "work",
      config: { folder: "archive" },
    });
  });

  it("renames a connection named after its account and gives it a topic", async () => {
    const user = userEvent.setup();
    const { api } = await openApp([UNNAMED], {
      [`PATCH /api/v1/connections/${UNNAMED.id}`]: { body: UNNAMED },
    });

    await user.click(
      within(await findConnectionRow(UNNAMED)).getByRole("button", { name: "Configure" }),
    );
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("octo-glass");
    expect(screen.getByLabelText<HTMLInputElement>("Topic").value).toBe("");

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "personal");
    await user.type(screen.getByLabelText("Topic"), "Code");
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]?.body).toEqual({
      label: "personal",
      labels: ["Code"],
      config: {},
      // The type polls feeds, so their intervals are sent whole: every feed
      // is on its default.
      feedIntervals: {},
    });
  });

  it("shows a rejected setting's error under that setting", async () => {
    const user = userEvent.setup();
    const complaint = "no such folder";
    await openApp([PAPER], {
      [`PATCH /api/v1/connections/${PAPER.id}`]: buildRefusal("the settings were refused", [
        { path: ["config", "folder"], message: complaint },
      ]),
    });

    await user.click(
      within(await findConnectionRow(PAPER)).getByRole("button", { name: "Configure" }),
    );
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await screen.findByText(new RegExp(complaint));
    expectMessageAtField(
      complaint,
      screen.getByLabelText(/folder/i),
      screen.getByLabelText("Name"),
    );
  });
});

describe("Connections > configuring a setting that loads its choices", () => {
  /** A type with a team to pick, a list of projects to pick, and a plain note. */
  const DESK_TYPE = {
    type: "deskfront/desk",
    displayName: "Deskfront",
    setup: [{ kind: "credentials", fields: [{ name: "token", label: "Access token" }] }],
    configSchema: {
      type: "object",
      properties: {
        team: { type: "string", title: "Team", "x-choices": true },
        projects: {
          type: "array",
          items: { type: "string" },
          title: "Projects",
          "x-choices": true,
        },
        note: { type: "string", title: "Note" },
      },
      required: [],
      additionalProperties: false,
    },
  };

  const DESK: Connection = {
    ...PAPER,
    id: "0199c0ff-ffff-7000-8000-000000000006",
    type: DESK_TYPE.type,
    label: "desk",
    displayName: "acct:desk-work",
    labels: [],
    config: { team: "t2", projects: ["p1"], note: "keep" },
  };

  const CHOICES_PATH = `GET /api/v1/connections/${DESK.id}/choices`;

  const TEAMS = [
    { value: "t1", label: "Backend" },
    { value: "t2", label: "Web" },
    { value: "t3", label: "Design" },
  ];
  const PROJECTS = [
    { value: "p1", label: "Checkout" },
    { value: "p2", label: "Search" },
  ];

  /** Opens the Configure form of `connection`, with the choices it is told to load. */
  const openDesk = async (
    answers: Readonly<Record<string, Handler>>,
    connection: Connection = DESK,
  ) => {
    const user = userEvent.setup();
    const app = await openApp([connection], {
      "GET /api/v1/plugins": { body: [...CATALOG, buildPlugin("deskfront", DESK_TYPE)] },
      [`PATCH /api/v1/connections/${connection.id}`]: { body: connection },
      ...answers,
    });
    await user.click(
      within(await findConnectionRow(connection)).getByRole("button", { name: "Configure" }),
    );
    return { ...app, user };
  };

  const loaded: Record<string, Handler> = {
    [`${CHOICES_PATH}/team`]: { body: { choices: TEAMS } },
    [`${CHOICES_PATH}/projects`]: { body: { choices: PROJECTS } },
  };

  it("draws a single value as a dropdown of labels, with the stored value selected", async () => {
    const { api, user } = await openDesk(loaded);

    const team = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Team" });
    await waitFor(() => {
      expect(
        within(team)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual(["Not set", "Backend", "Web", "Design"]);
    });
    expect(team.value).toBe("t2");
    // 3 choices are few enough that no filter box shows.
    expect(screen.queryByLabelText("Filter Team")).toBeNull();

    await user.selectOptions(team, "Design");
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    // The note is a plain field and is saved as it was.
    expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
      label: "desk",
      config: { team: "t3", projects: ["p1"], note: "keep" },
    });
  });

  it("draws a list as checkboxes of labels, and saves the values ticked", async () => {
    const { api, user } = await openDesk(loaded);

    const projects = await screen.findByRole("group", { name: "Projects" });
    const checkout = await within(projects).findByRole<HTMLInputElement>("checkbox", {
      name: "Checkout",
    });
    expect(checkout.checked).toBe(true);
    expect(
      within(projects).getByRole<HTMLInputElement>("checkbox", { name: "Search" }).checked,
    ).toBe(false);

    await user.click(within(projects).getByRole("checkbox", { name: "Search" }));
    await user.click(checkout);
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
      label: "desk",
      config: { team: "t2", projects: ["p2"], note: "keep" },
    });
  });

  it("falls back to the plain widget, with the reason above it, when the choices cannot load", async () => {
    const reason = "Deskfront refused the token. Reconnect the connection.";
    const refused: Handler = {
      status: 409,
      body: { error: { code: "invalid_state", message: reason } },
    };
    const { api, user } = await openDesk({
      [`${CHOICES_PATH}/team`]: refused,
      [`${CHOICES_PATH}/projects`]: refused,
    });

    const team = await screen.findByLabelText<HTMLInputElement>("Team");
    expect(team.tagName).toBe("INPUT");
    expect(team.value).toBe("t2");
    // The reason sits above the input it is about, not below it.
    const [first] = screen.getAllByText(reason);
    expect(first?.compareDocumentPosition(team)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByLabelText<HTMLInputElement>("Projects entry 1").value).toBe("p1");

    // The value can still be edited and saved.
    await user.clear(team);
    await user.type(team, "t9");
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(api.calls.find((call) => call.method === "PATCH")?.body).toMatchObject({
      config: { team: "t9" },
    });
  });
});

describe("Connections > configuring how often a connection is polled", () => {
  const openPolling = async (connection: Connection, answer: Handler = { body: connection }) => {
    const user = userEvent.setup();
    const app = await openApp([connection], {
      [`PATCH /api/v1/connections/${connection.id}`]: answer,
    });
    await user.click(
      within(await findConnectionRow(connection)).getByRole("button", { name: "Configure" }),
    );
    return { ...app, user };
  };

  it("saves a typed interval and leaves an empty feed on its default", async () => {
    const { api, user } = await openPolling(GLASS);

    await user.type(screen.getByLabelText("Check runs"), "90");
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]?.body).toEqual({
      label: "work",
      config: {},
      feedIntervals: { check_runs: 90 },
    });
  });

  it("refuses an interval that is not a whole number under its field, and sends nothing", async () => {
    const complaint = "Enter a whole number of seconds.";
    const { api, user } = await openPolling(GLASS);
    const repos = screen.getByLabelText<HTMLInputElement>("Repos");

    await user.type(repos, "abc");
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await screen.findByText(complaint);
    expectMessageAtField(complaint, repos, screen.getByLabelText("Check runs"));
    // What the user typed stays, so they can see what to fix.
    expect(repos.value).toBe("abc");
    expect(listWrites(api)).toHaveLength(0);

    await user.clear(repos);
    await user.type(repos, "300");
    expect(screen.queryByText(complaint)).toBeNull();
    await user.click(within(getFormWithField("Name")).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(listWrites(api)).toHaveLength(1);
    });
    expect(listWrites(api)[0]?.body).toMatchObject({ feedIntervals: { repos: 300 } });
  });
});

describe("Connections > a device flow", () => {
  const START = {
    setupId: "setup-1",
    userCode: "WDJB-MJHT",
    verificationUri: "https://glasshouse.test/login/device",
    // Far off, so no test runs into the code's expiry by accident.
    expiresAt: "2099-01-01T00:00:00.000Z",
    interval: 5,
  };
  const START_PATH = "/api/v1/oauth/device/start";
  const POLL_PATH = "/api/v1/oauth/device/poll";

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Returns a handler that answers each poll with the next outcome, then repeats the last. */
  const answerPolls = (...outcomes: readonly unknown[]): Handler => {
    let index = 0;
    return () => ({ body: outcomes[Math.min(index++, outcomes.length - 1)] });
  };

  const countPolls = (api: { readonly calls: readonly { path: string }[] }) =>
    api.calls.filter((call) => call.path === POLL_PATH).length;

  /** Advances the fake clock, and lets React and the promises it resolves catch up. */
  const advanceClock = (milliseconds: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds);
    });

  /**
   * Advances the fake clock a millisecond at a time until `predicate` returns
   * true. A response reaches the screen through a few promises and a timer or
   * two, and `findBy*` never fires while the clock is fake.
   */
  const pumpUntil = async (predicate: () => boolean): Promise<void> => {
    for (let step = 0; step < 50; step++) {
      if (predicate()) return;
      await advanceClock(1);
    }
    throw new Error("the condition never became true");
  };

  const isCodeShown = (code: string) => () => screen.queryByText(code) !== null;

  /**
   * Opens the Glasshouse setup and starts the device flow under a fake clock.
   * The clock is faked only now, because user-event waits on timers that a
   * fake clock never fires.
   */
  const startSignIn = async (extra: Readonly<Record<string, Handler>>) => {
    const user = userEvent.setup();
    const app = await openApp([], { [`POST ${START_PATH}`]: { body: START }, ...extra });
    await user.click(
      within(await findTypeOffer("Glasshouse")).getByRole("button", { name: "Connect" }),
    );
    // `Date` is faked too, so the code's expiry comes with the fake time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with Glasshouse" }));
    await pumpUntil(isCodeShown(START.userCode));
    return app;
  };

  it("offers the device flow first, and pasting a token as the alternative", async () => {
    const user = userEvent.setup();
    await openApp([]);

    expect(readPageText(await findTypeOffer("Glasshouse"))).toContain(
      "sign in with Glasshouse or paste a token",
    );
    await user.click(
      within(await findTypeOffer("Glasshouse")).getByRole("button", { name: "Connect" }),
    );

    const signIn = screen.getByRole("button", { name: "Sign in with Glasshouse" });
    const paste = screen.getByRole("button", { name: "Paste a token instead" });
    expectInDocumentOrder([screen.getByRole("button", { name: "Cancel" }), signIn, paste]);
    expect(screen.queryByLabelText("Personal access token")).toBeNull();
    // The sign-in is the whole setup: no name, no topic.
    expectNoNameOrTopic();
  });

  it("shows the code, waits for the approval, and then shows the new connection", async () => {
    const { api, hold } = await startSignIn({
      [`POST ${POLL_PATH}`]: answerPolls(
        { status: "pending", interval: 5 },
        { status: "unreachable", interval: 5 },
        { status: "done", connection: GLASS },
      ),
    });

    expect(listWrites(api)[0]).toMatchObject({ method: "POST", path: START_PATH });
    expect(listWrites(api)[0]?.body).toEqual({ type: "glasshouse/glass" });
    expect(readPageText()).toContain("Connect Glasshouse");
    expect(screen.getByRole("button", { name: "Copy code" })).toBeDefined();
    const open = screen.getByRole("link", { name: "Open Glasshouse" });
    expect(open.getAttribute("href")).toBe(START.verificationUri);
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expectInDocumentOrder([screen.getByRole("button", { name: "Cancel" }), open]);
    expect(readPageText(screen.getByRole("status"))).toContain(
      "Waiting for you to approve Hercule on Glasshouse.",
    );

    // The first poll waits for the interval the start returned.
    await advanceClock(4000);
    expect(countPolls(api)).toBe(0);
    await advanceClock(1500);
    expect(countPolls(api)).toBe(1);

    // A provider that cannot be reached leaves the flow open.
    await advanceClock(6000);
    expect(countPolls(api)).toBe(2);
    expect(readPageText(screen.getByRole("status"))).toContain("Cannot reach Glasshouse");

    hold([GLASS]);
    await advanceClock(6000);
    expect(countPolls(api)).toBe(3);
    await pumpUntil(() => screen.queryByText(START.userCode) === null);

    vi.useRealTimers();
    expect(readPageText(await findConnectionRow(GLASS))).toContain("octo-glass");
  });

  it("says why the flow ended, stops polling, and starts again with a new code", async () => {
    // The controller's own words when the provider answers `expired_token`.
    const message = "the code expired before it was approved";
    let starts = 0;
    const { api } = await startSignIn({
      [`POST ${START_PATH}`]: () => {
        starts++;
        return {
          body: starts === 1 ? START : { ...START, setupId: "setup-2", userCode: "KQRT-ZXPV" },
        };
      },
      [`POST ${POLL_PATH}`]: answerPolls({ status: "expired", message }),
    });

    await advanceClock(5500);
    const alert = readPageText(screen.getByRole("alert"));
    expect(alert).toContain("The sign-in expired before it was approved.");
    expect(alert).toContain(message);
    expect(screen.queryByText(START.userCode)).toBeNull();
    await advanceClock(30_000);
    expect(countPolls(api)).toBe(1);

    const again = screen.getByRole("button", { name: "Start again" });
    expectInDocumentOrder([screen.getByRole("button", { name: "Cancel" }), again]);
    fireEvent.click(again);
    await pumpUntil(isCodeShown("KQRT-ZXPV"));

    expect(starts).toBe(2);
    expect(listWrites(api).filter((call) => call.path === START_PATH)[1]?.body).toEqual({
      type: "glasshouse/glass",
    });
  });

  it("stops polling once the user cancels", async () => {
    const { api } = await startSignIn({
      [`POST ${POLL_PATH}`]: answerPolls({ status: "pending", interval: 5 }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await advanceClock(30_000);

    expect(screen.queryByText(START.userCode)).toBeNull();
    expect(countPolls(api)).toBe(0);
  });

  it("reconnects an existing connection through the device flow", async () => {
    const user = userEvent.setup();
    const stale: Connection = { ...GLASS, status: "needs-reauth" };
    const { api } = await openApp([stale], {
      [`POST ${START_PATH}`]: { body: START },
      [`POST ${POLL_PATH}`]: answerPolls({ status: "done", connection: GLASS }),
    });

    await user.click(
      within(await findConnectionRow(stale)).getByRole("button", { name: "Reconnect" }),
    );
    expect(readPageText()).toContain("Reconnect Glasshouse");
    // The connection keeps its name and topic, so a reconnect does not ask for them.
    expectNoNameOrTopic();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with Glasshouse" }));
    await pumpUntil(isCodeShown(START.userCode));

    expect(listWrites(api)[0]?.body).toEqual({ type: "glasshouse/glass", connectionId: GLASS.id });

    await advanceClock(5500);
    expect(countPolls(api)).toBe(1);
    await pumpUntil(() => screen.queryByText(START.userCode) === null);
  });
});

describe("Connections' search params", () => {
  it("opens the Reconnect panel of a working connection named by `reconnect`, then removes the parameter", async () => {
    const { router } = await openApp([PAPER, SKY], {}, `/connections?reconnect=${PAPER.id}`);

    await screen.findByText(PAPER.displayName);
    // The connection is connected, so its row has no Reconnect button: the
    // panel is open because the address asked for it.
    expect(
      within(await findConnectionRow(PAPER)).queryByRole("button", { name: "Reconnect" }),
    ).toBeNull();
    expect(readPageText(await findConnectionRow(PAPER))).toContain("Reconnect Paper Trail");
    expect(readPageText(await findConnectionRow(SKY))).not.toContain("Reconnect Skyline");
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
    expect(router.state.location.pathname).toBe("/connections");
    // The panel stays open after the parameter is gone.
    expect(readPageText(await findConnectionRow(PAPER))).toContain("Reconnect Paper Trail");
  });

  it("says so when the connection named by `reconnect` no longer exists", async () => {
    const { router } = await openApp([PAPER], {}, `/connections?reconnect=${SKY.id}`);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "That connection no longer exists, so there is nothing to reconnect.",
    );
    expect(readPageText()).not.toContain("Reconnect Paper Trail");
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
  });
});

describe("Connections > the agent tools note", () => {
  const PALLET_PLUGIN: Plugin = {
    ...buildPlugin("pallet", { type: "pallet/pallet", displayName: "Pallet" }),
    capabilities: ["connections", "mcp-servers"],
    contributions: [
      {
        extensionPoint: "connection-type",
        id: "pallet/pallet",
        definition: { type: "pallet/pallet", displayName: "Pallet", setup: [] },
      },
      {
        extensionPoint: "mcp-server",
        id: "pallet/pallet",
        definition: {
          displayName: "Pallet",
          description: "The Pallet MCP server.",
          connectionType: "pallet/pallet",
          origin: "https://mcp.pallet.example",
        },
      },
    ],
  };
  const PALLET: Connection = {
    ...PAPER,
    id: "0199c0ff-9999-7000-8000-000000000008",
    type: "pallet/pallet",
    label: "depot",
    displayName: "acct:pallet-depot",
    labels: [],
  };
  const SERVER_ID = "0199c0ff-5555-7000-8000-000000000001";
  const buildPalletServer = (overrides: Record<string, unknown> = {}) => ({
    id: SERVER_ID,
    name: "pallet",
    source: { kind: "plugin", contributionId: "pallet/pallet", connectionId: PALLET.id },
    enabled: true,
    status: "ready",
    statusDetail: null,
    tools: [],
    checkedAt: "2026-11-20T09:00:00.000Z",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-20T09:00:00.000Z",
    ...overrides,
  });

  /** Opens the screen with the Pallet plugin, whose server `servers()` returns. */
  const openWithServers = (servers: () => readonly unknown[]) =>
    openApp([PAPER, PALLET], {
      "GET /api/v1/plugins": { body: [...CATALOG, PALLET_PLUGIN] },
      "GET /api/v1/mcp-servers": () => ({ body: { items: servers() } }),
    });

  const findNote = async (): Promise<HTMLElement> => {
    const row = await findConnectionRow(PALLET);
    // The note reads the servers itself, after the row has drawn.
    return within(row).findByRole("link", { name: /agent tools/ });
  };

  it("says agent tools are off, and leads to the list, while no server exists", async () => {
    await openWithServers(() => []);

    const note = await findNote();
    expect(note.textContent).toBe("agent tools off");
    expect(note.getAttribute("href")).toBe("/settings/mcp-servers");
    expect(note.getAttribute("title")).toBe(
      "Agent tools are switched on and off in Settings > MCP servers",
    );
    // The Connection has no switch of its own.
    expect(within(await findConnectionRow(PALLET)).queryByRole("switch")).toBeNull();
  });

  it("says agent tools are on for a ready server, and leads to its page", async () => {
    await openWithServers(() => [buildPalletServer()]);

    const note = await findNote();
    expect(note.textContent).toBe("agent tools on");
    expect(note.getAttribute("href")).toBe(`/settings/mcp-servers/${SERVER_ID}`);
    expect(note.className).not.toContain("text-fail");
  });

  it("says agent tools are not available when the servers cannot be read, and keeps the Connection's own actions", async () => {
    await openApp([PAPER, PALLET], {
      "GET /api/v1/plugins": { body: [...CATALOG, PALLET_PLUGIN] },
      "GET /api/v1/mcp-servers": {
        status: 500,
        body: buildErrorBody("internal", "The servers could not be read."),
      },
    });

    const row = await findConnectionRow(PALLET);
    const note = await within(row).findByText("agent tools: not available");
    expect(note.className).toContain("text-muted");
    expect(note.className).not.toContain("text-fail");
    expect(within(row).queryByRole("link")).toBeNull();
    // The note's failure does not take the row or the screen away.
    expect(within(row).getByRole("button", { name: "Delete" })).toBeDefined();
    expect(
      within(await findConnectionRow(PAPER)).getByRole("button", { name: "Delete" }),
    ).toBeDefined();
    expect(within(await findConnectionRow(PAPER)).queryByText(/agent tools/)).toBeNull();
  });

  it("shows a status that changes elsewhere, and holds the mcpServer topic only while open", async () => {
    let held = [buildPalletServer({ status: "checking" })];
    const { live, router } = await openWithServers(() => held);
    expect((await findNote()).textContent).toBe("agent tools: checking");
    await waitFor(() => {
      expect(live.topics()).toContain("mcpServer");
    });

    held = [buildPalletServer()];
    act(() => {
      live.push("mcpServer", { _tag: "invalidate", ids: [SERVER_ID], kind: "updated" });
    });
    await waitFor(async () => {
      expect((await findNote()).textContent).toBe("agent tools on");
    });

    await act(() => router.navigate({ to: "/settings/plugins" }));
    await waitFor(() => {
      expect(live.topics()).not.toContain("mcpServer");
    });
  });
});
