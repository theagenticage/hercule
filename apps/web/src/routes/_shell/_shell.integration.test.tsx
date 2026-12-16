import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { renderApp, stubApi, type Handler } from "../../app/testing";
import { NOT_FOUND_HEADLINE } from "../../screens/fallbacks";

const api: Readonly<Record<string, Handler>> = {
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
  // Of the screens here, Tasks, Runs, Workflows, Fleet, Connections, Plugins,
  // Secrets, Bounds, Assistants, MCP servers and Notifications load data of their own.
  // The sidebar counts the new notifications.
  "GET /api/v1/tasks": { body: { items: [] } },
  "GET /api/v1/assistants": { body: { items: [] } },
  "GET /api/v1/runs": { body: { items: [] } },
  "GET /api/v1/workflows": { body: { items: [] } },
  "GET /api/v1/plugins": { body: [] },
  "GET /api/v1/projects": { body: { items: [] } },
  "GET /api/v1/runners": { body: { items: [] } },
  "GET /api/v1/provider-accounts": { body: [] },
  "GET /api/v1/profiles": { body: { items: [] } },
  "GET /api/v1/secrets": { body: { items: [] } },
  "GET /api/v1/triggers": { body: { items: [] } },
  "GET /api/v1/connections": { body: { items: [] } },
  "GET /api/v1/mcp-servers": { body: { items: [] } },
  "GET /api/v1/notifications": { body: { items: [] } },
  "GET /api/v1/notifications/count": { body: { count: 0 } },
  "GET /api/v1/controller": {
    body: {
      id: "01a06d02-a000-7000-8000-000000000001",
      publicKey: "bm90LWEta2V5",
      version: "0.1.0",
      defaultRunnerId: null,
      localRunnerId: null,
      textGeneration: { model: null, lastFailure: null, unavailableReason: null },
    },
  },
};

/** Every screen inside the shell, with its title and the first text it shows. */
const screens: readonly [path: string, title: string, headline: string][] = [
  ["/", "Sessions", "No runner has been detected on this machine."],
  ["/check-in", "Check-in", "Nothing in motion yet."],
  ["/tasks", "Tasks", "No tasks yet."],
  ["/runs", "Runs", "No runs yet."],
  ["/workflows", "Workflows", "No workflows yet."],
  ["/fleet", "Fleet", "Add machine"],
  ["/connections", "Connections", "Nothing connected yet."],
  ["/notifications", "Notifications", "Decisions and outcomes will land here."],
  ["/settings/profile", "Profile", "Timezone"],
  ["/settings/threads", "Threads", "Sidebar rows"],
  ["/settings/assistants", "Assistants", "No assistants."],
  ["/settings/mcp-servers", "MCP servers", "From your Connections"],
  ["/settings/identities", "Identities", "No platform identity is paired."],
  [
    "/settings/permission-profiles",
    "Permission profiles",
    "Permission profiles are not editable yet.",
  ],
  ["/settings/secrets", "Secrets", "No secrets are stored."],
  ["/settings/bounds", "Bounds", "No trigger has a bound to show yet."],
  ["/settings/plugins", "Plugins", "No plugins are installed."],
  ["/settings/system", "System", "The rest of the controller's settings are not editable yet."],
];

describe("every screen inside the shell", () => {
  it.each(screens)("%s is titled %s and shows its own headline", async (path, title, headline) => {
    const { router } = await renderApp({ path, api: stubApi(api).fetch, token: "held" });

    expect(router.state.location.pathname).toBe(path);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
    expect(screen.getAllByText(headline).length).toBeGreaterThan(0);
  });

  it("redirects a section path to the first screen of its sub-navigation", async () => {
    const { router } = await renderApp({
      path: "/settings",
      api: stubApi(api).fetch,
      token: "held",
    });

    expect(router.state.location.pathname).toBe("/settings/profile");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Profile");
  });

  it("shows a failed entry check as a Hercule screen with a link home", async () => {
    const broken: Readonly<Record<string, Handler>> = {
      ...api,
      "GET /api/v1/settings": { status: 500, body: { error: { code: "internal", message: "no" } } },
    };
    await renderApp({ path: "/tasks", api: stubApi(broken).fetch, token: "held" });

    expect(screen.getByText("This screen did not load")).toBeDefined();
    expect(screen.getByRole("link", { name: "Go to Sessions" })).toBeDefined();
    // The entry guard failed before the shell mounted, so there is no sidebar.
    expect(screen.queryByRole("navigation", { name: "Hercule" })).toBeNull();
  });

  // `/intake` was a screen until the web app's Intake was retired (#536); an
  // old bookmark to it now reaches the not-found screen like any other path.
  it.each(["/nope", "/intake"])(
    "shows %s as not found inside the shell, keeping the sidebar",
    async (path) => {
      const { router } = await renderApp({ path, api: stubApi(api).fetch, token: "held" });

      expect(router.state.location.pathname).toBe(path);
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Not found");
      expect(screen.getByText(NOT_FOUND_HEADLINE)).toBeDefined();
      expect(screen.getByRole("navigation", { name: "Hercule" })).toBeDefined();
      expect(screen.getByRole("link", { name: "Go to Sessions" })).toBeDefined();
    },
  );

  it("shows a path that cannot be decoded as a Hercule screen", async () => {
    // A malformed percent escape fails to decode before any route is matched,
    // so this path never reaches the shell.
    await renderApp({ path: "/%zz", api: stubApi(api).fetch, token: "held" });

    expect(screen.getByText("No screen here")).toBeDefined();
    expect(screen.getByRole("link", { name: "Go to Sessions" })).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "Hercule" })).toBeNull();
  });
});
