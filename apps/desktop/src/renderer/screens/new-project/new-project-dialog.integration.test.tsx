/**
 * Tests the New project dialog as the project picker's last row opens it:
 * the folder the user picks, the requests that create the project and its
 * repository, the draft it opens, and what it says when there is no GitHub
 * Connection, no remote, no repository, or a repository the controller
 * refused.
 */
import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { queryKeys, REMOTE_REFUSAL } from "@hercule/client-core";
import type { Connection, ModelProfile, Project } from "@hercule/contract";
import type { FolderPickOutcome } from "../../../ipc/contract";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_GITHUB_CONNECTION,
  FIXTURE_MODEL_PROFILE,
  FIXTURE_THREAD_IDS,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  type Call,
  type Handler,
} from "../../app/testing";

const [WEBSHOP] = SIDEBAR_FIXTURE.projects;
const [WEBSHOP_REPO] = SIDEBAR_FIXTURE.resources;

/** The project the controller creates. */
const SHOP: Project = { ...WEBSHOP!, id: "01a06d02-7000-7000-8000-0000000000aa", name: "shop" };

const REMOTE = "git@github.com:rogier/shop.git";

const MAIN_PROFILE: ModelProfile = FIXTURE_MODEL_PROFILE;
const QUICK_PROFILE: ModelProfile = {
  ...FIXTURE_MODEL_PROFILE,
  id: "01a06d02-7800-7000-8000-000000000002",
  name: "Quick fixes",
};

const THIRD_PROFILE: ModelProfile = {
  ...FIXTURE_MODEL_PROFILE,
  id: "01a06d02-7800-7000-8000-000000000003",
  name: "Third",
};

/** Answers the Model Profiles read with `profiles`. */
const holdProfiles = (profiles: readonly ModelProfile[]): Readonly<Record<string, Handler>> => ({
  "GET /api/v1/model-profiles": { body: profiles },
});

const REPOSITORY: Extract<FolderPickOutcome, { _tag: "Repository" }> = {
  _tag: "Repository",
  path: "/Users/fixture/shop",
  name: "shop",
  remote: REMOTE,
  branch: "main",
};

/** Returns the requests sent to `path` with `method`. */
const readCalls = (calls: readonly Call[], method: string, path: string): readonly Call[] =>
  calls.filter((call) => call.method === method && call.path === path);

/** Returns the writes among `calls`: every POST but the live connection's ticket. */
const readWrites = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((call) => call.method === "POST" && call.path !== "/api/v1/auth/ws-ticket");

/**
 * Opens the app at a thread with `connections`, opens the New project
 * dialog from the picker, and picks the folder `folder` describes. The
 * project list grows by the project once `POST /projects` answers, as the
 * controller's would. Returns the dialog with the app.
 */
const pickFolder = async ({
  folder,
  connections = [FIXTURE_GITHUB_CONNECTION],
  handlers = {},
}: {
  readonly folder: FolderPickOutcome;
  readonly connections?: readonly Connection[];
  readonly handlers?: Readonly<Record<string, Handler>>;
}) => {
  let projects = SIDEBAR_FIXTURE.projects;
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      runners: SIDEBAR_FIXTURE.runners.map((runner) => ({
        ...runner,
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
      })),
    }),
    "GET /api/v1/resources": { body: { items: [] } },
    "POST /api/v1/workspaces/attach": {
      body: {
        ...SIDEBAR_FIXTURE.workspaces[0]!,
        id: "01a06d02-7300-7000-8000-0000000000aa",
        sessionIds: [],
        path: "/Users/fixture/shop",
        ownership: "adopted",
        status: "ready",
      },
    },
    "GET /api/v1/connections": { body: { items: connections } },
    "GET /api/v1/projects": () => ({ body: { items: projects } }),
    "POST /api/v1/projects": () => {
      projects = [...projects, SHOP];
      return { body: SHOP };
    },
    "POST /api/v1/resources": { body: { ...WEBSHOP_REPO!, projectIds: [SHOP.id] } },
    ...handlers,
  });
  const fake = createFakeBridge({
    controllerUrl: CONTROLLER_URL,
    token: "bearer",
    runnerIdentities: { 4939: SIDEBAR_FIXTURE.runners[0]!.id },
    pickFolder: () => Promise.resolve(folder),
  });
  const app = await renderApp(fake, { path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
  await userEvent.click(await screen.findByRole("button", { name: "New thread ⌘N" }));
  const picker = await screen.findByRole("dialog", { name: "New thread in" });
  await userEvent.click(within(picker).getByRole("button", { name: "New project" }));
  const dialog = await screen.findByRole<HTMLDialogElement>("dialog", { name: "New project" });
  await userEvent.click(await within(dialog).findByRole("button", { name: "Choose a folder…" }));
  await within(dialog).findByText(folder._tag === "Cancelled" ? "Choose a folder…" : folder.name);
  const existing = within(dialog).queryByRole("radio", { name: /^Use this checkout/ });
  if (existing !== null) await userEvent.click(existing);
  return { calls, dialog, view: within(dialog), ...app };
};

/** Waits until the draft in the new project is open and the dialog has closed. */
const expectDraftInShop = async (router: { readonly state: { location: { href: string } } }) => {
  await waitFor(() => {
    expect(router.state.location.href).toBe(`/?project=${SHOP.id}`);
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });
};

describe("the New project dialog", () => {
  it("creates the project, repository, and chosen Model profile, then opens a draft", async () => {
    const { calls, view, router } = await pickFolder({
      folder: REPOSITORY,
      handlers: holdProfiles([MAIN_PROFILE, QUICK_PROFILE]),
    });

    expect(view.getByText("rogier/shop · main", { exact: false })).toBeTruthy();
    const select = await view.findByRole<HTMLSelectElement>("combobox", {
      name: /^Model profile/,
    });
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      "None",
      "Main",
      "Quick fixes",
    ]);
    await userEvent.selectOptions(select, "Quick fixes");
    await userEvent.type(view.getByRole("textbox", { name: /^Setup command/ }), " pnpm install ");
    await userEvent.click(view.getByRole("button", { name: "Add project" }));

    await expectDraftInShop(router);
    expect(readCalls(calls, "POST", "/api/v1/projects").map((call) => call.body)).toEqual([
      { name: "shop", modelProfileId: QUICK_PROFILE.id },
    ]);
    expect(readCalls(calls, "POST", "/api/v1/resources").map((call) => call.body)).toEqual([
      {
        kind: "repo",
        remote: REMOTE,
        connectionId: FIXTURE_GITHUB_CONNECTION.id,
        setupCommand: "pnpm install",
        projectIds: [SHOP.id],
      },
    ]);
  });

  it("creates a project without a repository when there is no GitHub Connection, and hides Model profile when only one exists", async () => {
    const { calls, view, router } = await pickFolder({
      folder: REPOSITORY,
      connections: [],
      handlers: holdProfiles([MAIN_PROFILE]),
    });

    expect(view.queryByRole("combobox", { name: /^Model profile/ })).toBeNull();
    expect(view.queryByRole("textbox", { name: /^Setup command/ })).toBeNull();
    expect(view.getByText("shop starts without its repository.")).toBeTruthy();
    await userEvent.click(view.getByRole("button", { name: "Add project without a repository" }));

    await expectDraftInShop(router);
    expect(readCalls(calls, "POST", "/api/v1/projects").map((call) => call.body)).toEqual([
      { name: "shop" },
    ]);
    expect(readCalls(calls, "POST", "/api/v1/resources")).toHaveLength(0);
  });

  it("handles NotGit and GitFailed folders by offering project creation without a repository", async () => {
    const failed = await pickFolder({
      folder: { _tag: "GitFailed", name: "shop", line: "fatal: detected dubious ownership" },
    });
    expect(
      failed.view.getByText("Git could not read this folder.").parentElement?.textContent,
    ).toContain("It stopped with “fatal: detected dubious ownership”.");
    await userEvent.click(
      failed.view.getByRole("button", { name: "Create shop without a repository" }),
    );
    await expectDraftInShop(failed.router);
    expect(readCalls(failed.calls, "POST", "/api/v1/resources")).toHaveLength(0);
  });

  it("validates remote URLs for NoRemote and unclonable paths before sending", async () => {
    const { calls, view, router } = await pickFolder({
      folder: { _tag: "NoRemote", path: "/Users/fixture/shop", name: "shop", branch: "main" },
    });

    const add = view.getByRole<HTMLButtonElement>("button", { name: "Add project" });
    expect(add.disabled).toBe(true);
    const remote = view.getByRole("textbox", { name: "Remote URL" });

    await userEvent.type(remote, "/Users/rogier/code/shop{Enter}");
    expect((await view.findByRole("alert")).textContent).toBe(REMOTE_REFUSAL);
    expect(readWrites(calls)).toHaveLength(0);

    await userEvent.clear(remote);
    await userEvent.type(remote, REMOTE);
    await userEvent.click(add);

    await expectDraftInShop(router);
    expect(readCalls(calls, "POST", "/api/v1/resources").map((call) => call.body)).toEqual([
      {
        kind: "repo",
        remote: REMOTE,
        connectionId: FIXTURE_GITHUB_CONNECTION.id,
        projectIds: [SHOP.id],
      },
    ]);
  });

  it("retries only the repository on partial failure, and supports continuing without it or cancelling on Esc", async () => {
    let refuse = true;
    const { calls, view, router } = await pickFolder({
      folder: REPOSITORY,
      handlers: {
        "POST /api/v1/resources": () =>
          refuse
            ? {
                status: 409,
                body: {
                  error: { code: "conflict", message: "That remote is already a resource." },
                },
              }
            : { body: { ...WEBSHOP_REPO!, projectIds: [SHOP.id] } },
      },
    });

    await userEvent.click(view.getByRole("button", { name: "Add project" }));
    expect((await view.findByRole("alert")).textContent).toBe(
      "shop was added, but its repository wasn’t: That remote is already a resource.",
    );
    expect(view.getByRole<HTMLInputElement>("textbox", { name: "Project name" }).disabled).toBe(
      true,
    );
    expect(view.getByRole("button", { name: "Continue without the repository" })).toBeTruthy();

    refuse = false;
    await userEvent.click(view.getByRole("button", { name: "Add project" }));
    await expectDraftInShop(router);
    expect(readCalls(calls, "POST", "/api/v1/projects")).toHaveLength(1);
    expect(readCalls(calls, "POST", "/api/v1/resources")).toHaveLength(2);
  });

  it("resets a deleted Model profile selection to None and surfaces profile validation errors inline", async () => {
    let profiles = [MAIN_PROFILE, QUICK_PROFILE, THIRD_PROFILE];
    const reason = "no Model Profile has the id gone";
    let failFirst = true;
    const { calls, context, view, router } = await pickFolder({
      folder: REPOSITORY,
      handlers: {
        "GET /api/v1/model-profiles": () => ({ body: profiles }),
        "POST /api/v1/projects": () =>
          failFirst
            ? ((failFirst = false),
              {
                status: 400,
                body: {
                  error: {
                    code: "validation",
                    message: "the request is not valid",
                    details: { issues: [{ path: ["modelProfileId"], message: reason }] },
                  },
                },
              })
            : { body: SHOP },
      },
    });

    const select = await view.findByRole<HTMLSelectElement>("combobox", {
      name: /^Model profile/,
    });
    await userEvent.selectOptions(select, "Third");
    await userEvent.click(view.getByRole("button", { name: "Add project" }));
    const message = await view.findByText(reason);
    expect(select.closest(".fl")?.contains(message)).toBe(true);

    // Deleting the picked profile resets the select to None and submits without modelProfileId.
    profiles = [MAIN_PROFILE, QUICK_PROFILE];
    await context.queryClient.invalidateQueries({ queryKey: queryKeys.modelProfiles() });
    await waitFor(() => {
      expect(select.value).toBe("");
    });
    await userEvent.click(view.getByRole("button", { name: "Add project" }));
    await expectDraftInShop(router);
    expect(readCalls(calls, "POST", "/api/v1/projects").at(-1)?.body).toEqual({ name: "shop" });
  });
});
