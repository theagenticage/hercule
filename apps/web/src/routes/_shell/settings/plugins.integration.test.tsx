/**
 * Tests for Settings > Plugins: what the screen shows about each plugin, and
 * what each button sends to the controller. The config form is generated from
 * the plugin's own schema, and only the controller validates it. That is why
 * the rejected writes below are stubbed responses rather than something the
 * screen could check itself.
 */
import { describe, expect, it } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  expectInDocumentOrder,
  readPageText,
  renderApp,
  stubApi,
  type Handler,
} from "../../../app/testing";

interface Contribution {
  readonly extensionPoint: string;
  readonly id: string;
  readonly definition: unknown;
}

/** The Intake settings of a plugin that declares no event kinds and no signal kinds. */
const NO_INTAKE = { eventKinds: [], signalKinds: [] };

interface Fixture {
  readonly id: string;
  readonly displayName: string;
  readonly hostApi: number;
  readonly capabilities: readonly string[];
  readonly enabled: boolean;
  readonly status: unknown;
  readonly configSchema?: Record<string, unknown>;
  readonly markError?: string;
  readonly config: unknown;
  readonly contributions: readonly Contribution[];
  readonly intake: unknown;
  readonly entityKinds: readonly unknown[];
}

const EMPTY_SCHEMA = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

/** A running plugin with one contribution and nothing to configure. */
const ACTIVE: Fixture = {
  id: "quiet-sink",
  displayName: "Quiet Sink",
  hostApi: 1,
  capabilities: ["harnesses"],
  enabled: true,
  status: { _tag: "active" },
  configSchema: EMPTY_SCHEMA,
  config: {},
  contributions: [{ extensionPoint: "harness", id: "acme", definition: {} }],
  intake: NO_INTAKE,
  entityKinds: [],
};

const ACTIVATION_FAILURE = "the socket at /var/run/borked.sock refused the connection";

/** An enabled plugin that failed to start on this boot. */
const ERRORED: Fixture = {
  id: "borked-relay",
  displayName: "Borked Relay",
  hostApi: 1,
  capabilities: ["harnesses"],
  enabled: true,
  status: { _tag: "errored", message: ACTIVATION_FAILURE },
  configSchema: EMPTY_SCHEMA,
  config: {},
  contributions: [{ extensionPoint: "channel", id: "chatter", definition: {} }],
  intake: NO_INTAKE,
  entityKinds: [],
};

/** A plugin built for a host API this controller does not support, so it was never loaded. */
const REFUSED: Fixture = {
  id: "ancient-source",
  displayName: "Ancient Source",
  hostApi: 2,
  capabilities: ["harnesses"],
  enabled: true,
  status: { _tag: "refused", reason: { kind: "hostApi", expected: 1, actual: 2 } },
  config: {},
  contributions: [],
  intake: NO_INTAKE,
  entityKinds: [],
};

/** A plugin with one config field of every kind the generated form renders, all set. */
const CONFIGURABLE: Fixture = {
  id: "notes-sink",
  displayName: "Notes Sink",
  hostApi: 1,
  capabilities: ["harnesses", "kv"],
  enabled: true,
  status: { _tag: "active" },
  configSchema: {
    type: "object",
    properties: {
      endpoint: { type: "string", title: "Endpoint" },
      retries: { type: "integer", title: "Retries" },
      verbose: { type: "boolean", title: "Verbose" },
      mode: { type: "string", enum: ["fast", "slow"], title: "Mode" },
      tags: { type: "array", items: { type: "string" }, title: "Tags" },
    },
    required: ["endpoint"],
    additionalProperties: false,
  },
  config: {
    endpoint: "https://notes.test/ingest",
    retries: 3,
    verbose: true,
    mode: "fast",
    tags: ["alpha", "beta"],
  },
  contributions: [{ extensionPoint: "harness", id: "notes", definition: {} }],
  intake: NO_INTAKE,
  entityKinds: [],
};

const buildWriteRoutes = (plugin: Fixture): Readonly<Record<string, Handler>> => ({
  [`POST /api/v1/plugins/${plugin.id}/enable`]: { body: { ...plugin, enabled: true } },
  [`POST /api/v1/plugins/${plugin.id}/disable`]: {
    body: { ...plugin, enabled: false, status: { _tag: "inactive" } },
  },
  [`POST /api/v1/plugins/${plugin.id}/retry`]: { body: { ...plugin, status: { _tag: "active" } } },
  [`POST /api/v1/plugins/${plugin.id}/reset-state`]: { body: plugin },
  [`PUT /api/v1/plugins/${plugin.id}/config`]: { body: plugin },
});

/** Builds a stub controller that returns `plugins` and accepts every write to them. */
const buildController = (
  plugins: readonly Fixture[],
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
  "GET /api/v1/plugins": { body: plugins },
  ...plugins.reduce<Record<string, Handler>>(
    (all, plugin) => ({ ...all, ...buildWriteRoutes(plugin) }),
    {},
  ),
  ...extra,
});

const openApp = async (
  plugins: readonly Fixture[],
  extra: Readonly<Record<string, Handler>> = {},
) => {
  const api = stubApi(buildController(plugins, extra));
  const app = await renderApp({ path: "/settings/plugins", api: api.fetch, token: "held" });
  return { ...app, api };
};

/** Returns the writes sent for the plugin `id`, in order. */
const listWritesTo = (
  api: { readonly calls: readonly { method: string; path: string; body: unknown }[] },
  id: string,
) =>
  api.calls.filter(
    (call) => call.method !== "GET" && call.path.startsWith(`/api/v1/plugins/${id}`),
  );

/** Finds the card of one plugin: the section headed by its display name. */
const findPluginCard = async (plugin: Fixture): Promise<HTMLElement> => {
  const heading = await screen.findByText(plugin.displayName);
  const card = heading.closest("section");
  if (card === null) throw new Error(`no card around ${plugin.displayName}`);
  return card;
};

describe("Settings > Plugins", () => {
  it("shows each plugin's name, status and contributions", async () => {
    await openApp([ACTIVE, ERRORED, REFUSED]);

    const active = readPageText(await findPluginCard(ACTIVE));
    expect(active).toMatch(/active/i);
    expect(active).toMatch(/harness/i);
    expect(active).toContain("acme");

    const errored = readPageText(await findPluginCard(ERRORED));
    expect(errored).toMatch(/error/i);
    expect(errored).toMatch(/channel/i);
    expect(errored).toContain("chatter");

    const refused = readPageText(await findPluginCard(REFUSED));
    expect(refused).toMatch(/refused|not loaded|turned away/i);
  });

  it("shows why activation failed, and retries it", async () => {
    const user = userEvent.setup();
    const { api } = await openApp([ACTIVE, ERRORED, REFUSED]);

    const card = await findPluginCard(ERRORED);
    expect(readPageText(card)).toContain(ACTIVATION_FAILURE);

    await user.click(within(card).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(listWritesTo(api, ERRORED.id).map((call) => call.path)).toEqual([
        `/api/v1/plugins/${ERRORED.id}/retry`,
      ]);
    });

    for (const plugin of [ACTIVE, REFUSED]) {
      const other = within(await findPluginCard(plugin));
      expect(other.queryByRole("button", { name: "Retry" })).toBeNull();
    }
  });

  it("enables a plugin the user had disabled", async () => {
    const user = userEvent.setup();
    const off: Fixture = { ...ACTIVE, enabled: false, status: { _tag: "inactive" } };
    const { api } = await openApp([off]);

    const card = await findPluginCard(off);

    await user.click(within(card).getByRole("button", { name: "Enable" }));

    await waitFor(() => {
      expect(listWritesTo(api, off.id).map((call) => call.path)).toEqual([
        `/api/v1/plugins/${off.id}/enable`,
      ]);
    });
  });

  it("disables a running plugin", async () => {
    const user = userEvent.setup();
    const { api } = await openApp([ACTIVE, ERRORED, REFUSED]);

    const card = await findPluginCard(ACTIVE);

    await user.click(within(card).getByRole("button", { name: "Disable" }));

    await waitFor(() => {
      expect(listWritesTo(api, ACTIVE.id).map((call) => call.path)).toEqual([
        `/api/v1/plugins/${ACTIVE.id}/disable`,
      ]);
    });
  });
});

/** Returns every value in the form's inputs, selects and textareas, joined into one string. */
const readFormValues = (): string =>
  [...document.querySelectorAll("input, select, textarea")]
    .map((element) => (element as HTMLInputElement).value)
    .join(" | ");

describe("Settings > Plugins > configuration", () => {
  it("shows one field per setting, filled with the stored value", async () => {
    await openApp([CONFIGURABLE]);

    expect(screen.getByLabelText<HTMLInputElement>(/endpoint/i).value).toBe(
      "https://notes.test/ingest",
    );
    expect(screen.getByLabelText<HTMLInputElement>(/retries/i).value).toBe("3");
    expect(screen.getByLabelText<HTMLInputElement>(/verbose/i).checked).toBe(true);
    expect(screen.getByLabelText<HTMLSelectElement>(/mode/i).value).toBe("fast");
    // A list of strings has no single widget, so the test only checks the values.
    expect(readFormValues()).toContain("alpha");
    expect(readFormValues()).toContain("beta");
  });

  it("shows a rejected setting's error under that setting", async () => {
    const user = userEvent.setup();
    const complaint = "must be an https URL";
    await openApp([CONFIGURABLE], {
      [`PUT /api/v1/plugins/${CONFIGURABLE.id}/config`]: {
        status: 400,
        body: {
          error: {
            code: "validation",
            message: "the config does not match the plugin's schema",
            details: { issues: [{ path: ["endpoint"], message: complaint }] },
          },
        },
      },
    });

    await user.click(screen.getByRole("button", { name: "Save" }));

    const shown = await screen.findByText(new RegExp(complaint));
    let group: HTMLElement = shown;
    const endpoint = screen.getByLabelText(/endpoint/i);
    while (group.parentElement !== null && !group.contains(endpoint)) {
      group = group.parentElement;
    }
    expect(group.contains(endpoint)).toBe(true);
    expect(group.contains(screen.getByLabelText(/retries/i))).toBe(false);
  });
});

describe("Settings > Plugins > reset", () => {
  it("asks for confirmation, then resets the plugin's state", async () => {
    const user = userEvent.setup();
    const { api } = await openApp([CONFIGURABLE]);

    await user.click(await screen.findByRole("button", { name: "Reset plugin state" }));

    expect(listWritesTo(api, CONFIGURABLE.id)).toEqual([]);
    // Cancel comes before Confirm.
    const confirm = screen.getByRole("button", { name: "Confirm" });
    expectInDocumentOrder([screen.getByRole("button", { name: "Cancel" }), confirm]);

    await user.click(confirm);

    await waitFor(() => {
      expect(listWritesTo(api, CONFIGURABLE.id).map((call) => call.path)).toEqual([
        `/api/v1/plugins/${CONFIGURABLE.id}/reset-state`,
      ]);
    });
  });
});

describe("Settings > Plugins > live", () => {
  it("shows a plugin's new status when it changes elsewhere", async () => {
    let held: readonly Fixture[] = [ACTIVE, ERRORED];
    const { api, live } = await openApp(held, {
      "GET /api/v1/plugins": () => ({ body: held }),
    });

    expect(readPageText(await findPluginCard(ERRORED))).toMatch(/error/i);
    await waitFor(() => {
      expect(live.topics()).toContain("plugin");
    });
    const before = api.calls.filter((call) => call.path === "/api/v1/plugins").length;

    held = [ACTIVE, { ...ERRORED, status: { _tag: "active" } }];
    act(() => {
      live.push("plugin", { _tag: "invalidate", ids: [ERRORED.id], kind: "updated" });
    });

    await waitFor(async () => {
      expect(readPageText(await findPluginCard(ERRORED))).toMatch(/active/i);
    });
    // The card comes from a refetched list, not from the pushed message.
    expect(api.calls.filter((call) => call.path === "/api/v1/plugins").length).toBeGreaterThan(
      before,
    );
  });
});
