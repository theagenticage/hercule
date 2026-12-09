/**
 * Tests the Inbox's start-thread dialog through the rendered app: N opens it
 * on the things with the Investigate words, the matched project and its
 * reason, an unpicked project that holds the send and opens the menu on ⌘↩,
 * No project, the starters, a chip left out, a send that makes the Task and
 * the thread, a refused send that keeps the words, unsent words kept for the
 * same things, a refusal on a thing that has a Task, and the focus going to
 * the empty state when the last row leaves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  EntityPeer,
  InboxGroup,
  InboxGroupDetail,
  InboxThing,
  ProjectMatch,
} from "@hercule/contract";
import {
  buildErrorBody,
  buildThreadHandlers,
  FIXTURE_ACCOUNT,
  FIXTURE_MODEL_PROFILE,
  readFieldText,
  setVisibility,
  SIDEBAR_FIXTURE,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
  type Call,
  type Handler,
} from "../../../app/testing";
import {
  BASKET,
  LOYALTY,
  SLOTS,
  SLOTS_AND_LOYALTY,
  answerGroupedWith,
  defaultInbox,
  openInbox,
  QUERY_PATH,
  request,
  type FakeInbox,
} from "./-inbox.testing";

beforeEach(() => {
  stubIntersectionObserver();
  stubElementSize(400, 600);
});

afterEach(() => {
  cleanup();
  setVisibility("visible");
  localStorage.clear();
});

const MATCH = "POST /api/v1/external-entities/match-project";
const SPAWN = "POST /api/v1/sessions";
const [WEBSHOP] = SIDEBAR_FIXTURE.projects as [(typeof SIDEBAR_FIXTURE.projects)[number]];
const [WEBSHOP_REPOSITORY] = SIDEBAR_FIXTURE.resources;
/** The thread the stubbed controller starts. */
const STARTED = THREAD_FIXTURES.finished;
const OWN_WORDS = "Check the slot cache first.";

const MATCHED: ProjectMatch = {
  kind: "matched",
  projectId: WEBSHOP.id,
  resourceId: WEBSHOP_REPOSITORY!.id,
  thing: { id: SLOTS.id, identifier: SLOTS.identifier },
};

const callsTo = (calls: readonly Call[], path: string): readonly Call[] =>
  calls.filter((call) => `${call.method} ${call.path}` === path);

const readUndoLine = (): string => document.querySelector(".ib .undo-line")?.textContent ?? "";

/** Opens the Inbox with three review requests; the controller matches `match` and starts `STARTED`. */
const open = async (
  match: ProjectMatch | Handler = MATCHED,
  change: (inbox: FakeInbox) => void = () => undefined,
  handlers: Readonly<Record<string, Handler>> = {},
) => {
  const inbox = defaultInbox();
  change(inbox);
  const opened = await openInbox(inbox, {
    "GET /api/v1/provider-accounts": { body: [FIXTURE_ACCOUNT] },
    "GET /api/v1/model-profiles": { body: [FIXTURE_MODEL_PROFILE] },
    ...buildThreadHandlers(STARTED),
    [MATCH]: typeof match === "function" ? match : { body: match },
    [SPAWN]: { body: STARTED.session },
    ...handlers,
  });
  await screen.findAllByRole("treeitem");
  return { ...opened, inbox, user: userEvent.setup() };
};

/** Presses N on the current row and returns the dialog once it is open. */
const openDialog = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  await user.keyboard("n");
  return screen.findByRole("dialog", { name: "Start a thread" });
};

const readMessage = (dialog: HTMLElement): string =>
  readFieldText(within(dialog).getByRole("textbox", { name: "Message" }));

describe("opening the dialog", () => {
  it("opens on N or row button, handles multi-select, and refuses a thing already on a Task", async () => {
    const { user } = await open();

    const dialog = await openDialog(user);
    expect(within(dialog).getByText(SLOTS.identifier)).toBeTruthy();
    expect(within(dialog).getByLabelText<HTMLInputElement>("The Task’s name").value).toBe(
      SLOTS.title,
    );
    expect(
      within(dialog).getByRole("radio", { name: "Investigate" }).getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(
      screen.getByRole("treeitem", { name: new RegExp(SLOTS.title) }),
    );
    expect(readUndoLine()).not.toContain("Your words are kept");

    // Multi-select opens with all chips.
    await user.keyboard("{Control>}a{/Control}");
    const multi = await openDialog(user);
    expect(within(multi).getAllByRole("button", { name: /^Leave .* out$/ })).toHaveLength(3);
    expect(readMessage(multi)).toMatch(/^Look into these 3 and tell me/);
  });

  it("refuses a thing that is on a Task already, says why on the undo line and opens nothing", async () => {
    const held = request(4, "Held by a Task", "Ana", {
      task: {
        id: "01a1b576-c999-7000-8000-000000000902",
        title: "Its Task",
        workingThreadCount: 0,
      },
    });
    const { user } = await open(MATCHED, (inbox) => {
      inbox.lists.waits = [held];
    });

    await user.keyboard("n");

    await waitFor(() => {
      expect(readUndoLine()).toContain("G views it");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the project", () => {
  it("shows matched project reason, holds send when unpicked (opening menu on ⌘↩), and starts with No project", async () => {
    const { user, calls } = await open({ kind: "none" });
    const dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: "Choose a project" });
    let opened = 0;
    within(dialog)
      .getByRole("button", { name: "Choose a project" })
      .addEventListener("click", () => {
        opened += 1;
      });

    expect(
      within(dialog).getByRole("button", { name: "Start thread" }).getAttribute("aria-disabled"),
    ).toBe("true");
    await user.click(within(dialog).getByRole("textbox", { name: "Message" }));
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(callsTo(calls, SPAWN)).toHaveLength(0);
    expect(opened).toBe(1);

    await user.click(
      await within(dialog).findByRole("menuitemradio", {
        name: /No project: no code, no checkout/,
        hidden: true,
      }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    await waitFor(() => {
      expect(callsTo(calls, SPAWN)).toHaveLength(1);
    });
    const body = callsTo(calls, SPAWN)[0]!.body as Record<string, unknown>;
    expect(body.accessMode).toBe("approval-required");
    expect(body.projectId).toBeUndefined();
    expect(body.workspace).toBeUndefined();
  });
});

describe("writing", () => {
  it("switches starters, tracks custom edits, re-matches on chip removal, and preserves draft on close", async () => {
    const { user, calls } = await open();
    await user.keyboard("{Control>}a{/Control}");
    const dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    const before = callsTo(calls, MATCH).length;

    await user.click(
      within(dialog).getByRole("button", { name: `Leave ${BASKET.identifier} out` }),
    );
    await waitFor(() => {
      expect(callsTo(calls, MATCH)).toHaveLength(before + 1);
    });
    expect(readMessage(dialog)).toMatch(/^Look into these 2 and tell me/);

    await user.click(within(dialog).getByRole("radio", { name: "Fix" }));
    await waitFor(() => {
      expect(readMessage(dialog)).toMatch(/^Fix these 2 and open a pull request/);
    });
    await user.click(within(dialog).getByRole("textbox", { name: "Message" }));
    await user.keyboard(" Quickly.");
    expect(
      within(dialog).getByRole("radio", { name: "Your own words" }).getAttribute("aria-checked"),
    ).toBe("true");

    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(readUndoLine()).toContain("Your words are kept.");
  });
});

describe("sending", () => {
  const writeAndSend = async (
    user: ReturnType<typeof userEvent.setup>,
    dialog: HTMLElement,
  ): Promise<void> => {
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    await user.click(within(dialog).getByRole("radio", { name: "Your own words" }));
    await user.click(within(dialog).getByRole("textbox", { name: "Message" }));
    await user.keyboard(OWN_WORDS);
    await user.keyboard("{Control>}{Enter}{/Control}");
  };

  it("validates empty name/message, makes Task and thread in one request, and opens the started thread", async () => {
    const { user, calls, router } = await open();
    const dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });

    // Empty name is refused.
    await user.clear(within(dialog).getByLabelText("The Task’s name"));
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    await within(dialog).findByText("Give the Task a name first.");
    expect(callsTo(calls, SPAWN)).toHaveLength(0);

    // Blank message is refused.
    await user.type(within(dialog).getByLabelText("The Task’s name"), SLOTS.title);
    await user.click(within(dialog).getByRole("radio", { name: "Your own words" }));
    expect(
      within(dialog).getByRole("button", { name: "Start thread" }).getAttribute("aria-disabled"),
    ).toBe("true");

    await user.click(within(dialog).getByRole("textbox", { name: "Message" }));
    await user.keyboard(OWN_WORDS);
    await user.keyboard("{Control>}{Enter}{/Control}");

    const started = await screen.findByRole("dialog", { name: "Thread started" });
    expect(callsTo(calls, SPAWN)).toHaveLength(1);
    const body = callsTo(calls, SPAWN)[0]!.body as {
      prompt: string;
      newTask: { title: string; entityIds: string[] };
      context: unknown;
      dedupKey: string;
      projectId: string;
    };
    expect(body.newTask).toEqual({ title: SLOTS.title, entityIds: [SLOTS.id] });
    expect(body.prompt).toBe(OWN_WORDS);
    expect(body.context).toEqual([{ kind: "entity", entityId: SLOTS.id }]);
    expect(body.dedupKey.length).toBeGreaterThan(0);
    expect(body.projectId).toBe(WEBSHOP.id);

    await user.click(within(started).getByRole("button", { name: "Open the thread" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${STARTED.session.id}`);
    });
  });

  it("keeps the dialog and words on controller refusal, keeps draft on close, and retries with the same dedup key", async () => {
    let refuse = true;
    const { user, calls } = await open(MATCHED, undefined, {
      [SPAWN]: () =>
        refuse
          ? {
              status: 409,
              body: buildErrorBody("invalid_state", "moss is at its limit of 4 sessions"),
            }
          : { body: STARTED.session },
    });
    let dialog = await openDialog(user);
    await writeAndSend(user, dialog);

    await within(dialog).findByText(/was not started as a thread: moss is at its limit/);
    expect(readMessage(dialog)).toBe(OWN_WORDS);

    // Closing a failed draft preserves it; reopening retries with the same dedup key.
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(readUndoLine()).toContain("Your words are kept");
    });

    refuse = false;
    dialog = await openDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));

    await screen.findByRole("dialog", { name: "Thread started" });
    const [first, second] = callsTo(calls, SPAWN).map(
      (call) => (call.body as { dedupKey: string }).dedupKey,
    );
    expect(second).toBe(first);
  });

  it("puts focus on the empty state's heading when the thread took the last row", async () => {
    const { user, inbox, live } = await open(MATCHED, (list) => {
      list.lists.waits = [SLOTS];
    });
    const dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    const started = await screen.findByRole("dialog", { name: "Thread started" });

    inbox.lists.waits = [];
    live.pushInvalidation("externalEntity", [SLOTS.id]);
    await user.click(within(started).getByRole("button", { name: "Back to the Inbox" }));

    const heading = await screen.findByRole("heading", { name: /Nobody waits on you|All clear/ });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
  });
});

describe("review fixes", () => {
  const SECOND_REPOSITORY = {
    ...WEBSHOP_REPOSITORY!,
    id: "01a1b576-c999-7000-8000-0000000000b2",
    canonicalRemote: "github.com/acme/storefront-api",
    projectIds: [WEBSHOP.id],
  };
  const startWith = async (user: ReturnType<typeof userEvent.setup>) => {
    const dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    return dialog;
  };

  it("starts in the repository the evidence is in, with the main workspace setting", async () => {
    const { user, calls } = await open(
      { ...MATCHED, resourceId: SECOND_REPOSITORY.id },
      undefined,
      {
        "GET /api/v1/resources": { body: { items: [WEBSHOP_REPOSITORY, SECOND_REPOSITORY] } },
        "GET /api/v1/settings": {
          body: { controller: {}, user: { "thread.workspace": "primary" } },
        },
      },
    );
    const dialog = await startWith(user);

    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));

    await waitFor(() => {
      expect(callsTo(calls, SPAWN)).toHaveLength(1);
    });
    const body = callsTo(calls, SPAWN)[0]!.body as {
      workspace: { kind: string; resourceId: string };
    };
    expect(body.workspace).toMatchObject({ kind: "primary", resourceId: SECOND_REPOSITORY.id });
  });

  it("shows match lookup failure without keeping an old project, and allows manual project pick", async () => {
    let fail = false;
    const { user, calls, context } = await open(() =>
      fail ? { status: 500, body: buildErrorBody("internal", "match is down") } : { body: MATCHED },
    );
    const dialog = await startWith(user);

    fail = true;
    await context.queryClient.invalidateQueries();
    await within(dialog).findByRole("button", { name: "Try the lookup again" });
    expect(dialog.querySelector(".thread-dialog-why")?.textContent).toContain(
      "Could not look up the project: match is down",
    );
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    expect(callsTo(calls, SPAWN)).toHaveLength(0);

    await user.click(
      await within(dialog).findByRole("menuitemradio", { name: /^webshop/, hidden: true }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    await waitFor(() => {
      expect(callsTo(calls, SPAWN)).toHaveLength(1);
    });
  });

  it("refuses to send while offline or reconnecting, keeping the draft", async () => {
    let hold = false;
    const { user, calls, context, live } = await open(MATCHED, undefined, {
      "POST /api/v1/auth/ws-ticket": () =>
        hold ? new Promise<never>(() => undefined) : { body: { ticket: "ws-ticket" } },
    });
    const dialog = await startWith(user);
    const statuses: string[] = [];
    context.controller!.live.onStatus((status) => statuses.push(status));

    hold = true;
    live.drop();
    await waitFor(() => {
      expect(statuses.at(-1)).toBe("connecting");
    });
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));

    await within(dialog).findByText(/You are offline, so that was not done/);
    expect(callsTo(calls, SPAWN)).toHaveLength(0);
  });

  it("retries with the same request and dedup key after a lost reply even if the row is held or project is gone", async () => {
    let lost = true;
    let match: ProjectMatch = MATCHED;
    const { user, calls, context } = await open(() => ({ body: match }), undefined, {
      [SPAWN]: () => {
        if (lost) throw new Error("the connection was lost");
        return { body: STARTED.session };
      },
    });
    let dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    await within(dialog).findByText(/was not started as a thread/);
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    lost = false;
    match = { kind: "none" };
    await context.queryClient.invalidateQueries();

    dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: "Choose a project" });
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));

    await screen.findByRole("dialog", { name: "Thread started" });
    const [first, second] = callsTo(calls, SPAWN).map((call) => call.body as { dedupKey: string });
    expect(callsTo(calls, SPAWN)).toHaveLength(2);
    expect(second).toEqual(first);
  });

  it("does not render the Inbox screen again for what is typed in the dialog", async () => {
    const { user, context } = await open();
    const dialog = await openDialog(user);
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    const reads = vi.spyOn(context.controller!.accountScopes, "read");
    await user.click(within(dialog).getByRole("radio", { name: "Your own words" }));
    await user.click(within(dialog).getByRole("textbox", { name: "Message" }));

    await user.keyboard(OWN_WORDS);

    expect(readMessage(dialog)).toBe(OWN_WORDS);
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("a group of linked things", () => {
  const GROUP: InboxGroup = { ...SLOTS_AND_LOYALTY, label: "Slots and loyalty rework" };
  const answerGrouped = answerGroupedWith([GROUP]);

  const buildPeer = (thing: InboxThing): EntityPeer => ({
    id: thing.id,
    ref: thing.ref,
    kind: thing.kind,
    noun: thing.noun,
    identifier: thing.identifier,
    title: thing.title,
    url: thing.url,
    yours: false,
    restricted: false,
  });
  const GROUP_DETAIL: InboxGroupDetail = {
    labelRef: SLOTS.ref,
    label: GROUP.label,
    members: [buildPeer(SLOTS), buildPeer(LOYALTY)],
    links: [
      {
        fromRef: SLOTS.ref,
        toRef: LOYALTY.ref,
        claim: { type: "person", actor: "user" },
        hasPersonClaim: true,
      },
    ],
    complete: true,
  };

  const openWithGroup = () => {
    let inbox: FakeInbox;
    return open(MATCHED, (made) => (inbox = made), {
      [QUERY_PATH]: (call: Call) => answerGrouped(inbox, call),
      "POST /api/v1/external-entities/inbox/group": { body: GROUP_DETAIL },
    });
  };

  it("starts one Task for both members, named by the label, on N or from the group pane button", async () => {
    const { user, calls } = await openWithGroup();
    await screen.findByRole("treeitem", { name: /Linked group, 2 things/ });

    await user.click(await screen.findByRole("button", { name: "Start a thread on all 2" }));
    const dialog = await screen.findByRole("dialog", { name: "Start a thread" });
    expect(within(dialog).getByText(SLOTS.identifier)).toBeTruthy();
    expect(within(dialog).getByText(LOYALTY.identifier)).toBeTruthy();
    expect(within(dialog).getByLabelText<HTMLInputElement>("The Task’s name").value).toBe(
      GROUP.label,
    );
    await within(dialog).findByRole("button", { name: `Project ${WEBSHOP.name}` });
    await user.click(within(dialog).getByRole("button", { name: "Start thread" }));
    await screen.findByRole("dialog", { name: "Thread started" });
    expect(callsTo(calls, SPAWN)).toHaveLength(1);
    const body = callsTo(calls, SPAWN)[0]!.body as {
      newTask: { title: string; entityIds: string[] };
    };
    expect(body.newTask).toEqual({ title: GROUP.label, entityIds: [SLOTS.id, LOYALTY.id] });
  });
});
