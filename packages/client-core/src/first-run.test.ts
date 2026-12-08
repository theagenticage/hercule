import { GITHUB_CONNECTION_TYPE, type Assistant, type Connection } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import {
  addPutOffStep,
  buildAllSetAccountOffer,
  buildAllSetRecap,
  buildFirstRunHost,
  buildFirstRunLadder,
  buildProvidersStepText,
  buildRoomContents,
  decideFirstRunStep,
  findDoneSteps,
  findGitHubAccount,
  TRIAGE_READING_GITHUB,
  TRIAGE_WITHOUT_CONNECTIONS,
  type FirstRunDoneSteps,
  type FirstRunReads,
} from "./first-run";
import { buildProviderRows } from "./provider-rows";
import {
  ANTHROPIC_IDENTITY,
  BARE,
  buildProviderAccount,
  buildSnapshot,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
  WITH_CLAUDE,
  ZAI_IDENTITY,
} from "./providers.testing";
import { buildProject, buildRepo } from "./threads/workspaces.testing";

const GITHUB: Connection = {
  id: "01a06d02-7200-7000-8000-000000000001",
  type: GITHUB_CONNECTION_TYPE,
  label: "rogier",
  displayName: "rogier",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: "2026-09-05T09:00:00.000Z",
  updatedAt: "2026-09-05T09:00:00.000Z",
};

const SIGNED_IN = buildProviderAccount({ ...ANTHROPIC_IDENTITY, label: "Claude" }, [
  buildSnapshot(),
]);

/** Reads with nothing done yet. */
const NOTHING: FirstRunReads = {
  setupComplete: false,
  localRunner: null,
  accounts: [],
  providers: PROVIDERS,
  harnesses: HARNESSES,
  connections: [],
  projects: [],
};

/** Reads with every step done, on a runner that hosts six sessions. */
const EVERYTHING: FirstRunReads = {
  setupComplete: true,
  localRunner: { ...BARE, maxConcurrentSessions: 6 },
  accounts: [SIGNED_IN],
  providers: PROVIDERS,
  harnesses: HARNESSES,
  connections: [GITHUB],
  projects: [buildProject("01a06d02-7000-7000-8000-000000000001", "webshop")],
};

const NONE_DONE: FirstRunDoneSteps = {
  account: false,
  providers: false,
  github: false,
  project: false,
};

describe("first-run steps and ladder", () => {
  it("computes done steps, next step, put-off transitions, and ladder statuses", () => {
    expect(findDoneSteps(NOTHING)).toEqual(NONE_DONE);
    expect(findDoneSteps(EVERYTHING)).toEqual({
      account: true,
      providers: true,
      github: true,
      project: true,
    });

    const elsewhere = buildProviderAccount({ ...ANTHROPIC_IDENTITY, label: "Claude" }, [
      buildSnapshot({ runnerId: "01a06d02-beff-7037-9f5b-000000000000" }),
    ]);
    expect(findDoneSteps({ ...EVERYTHING, accounts: [elsewhere] }).providers).toBe(false);
    expect(findDoneSteps({ ...EVERYTHING, localRunner: null }).providers).toBe(false);

    const signedOut = buildProviderAccount({ ...ANTHROPIC_IDENTITY, label: "Claude" }, [
      buildSnapshot({ auth: { status: "unauthenticated" } }),
    ]);
    expect(findDoneSteps({ ...EVERYTHING, accounts: [signedOut] }).providers).toBe(false);

    const slack = { ...GITHUB, type: "slack/slack" };
    expect(findDoneSteps({ ...EVERYTHING, connections: [slack] }).github).toBe(false);

    expect(decideFirstRunStep(NONE_DONE, [])).toBe("account");
    expect(decideFirstRunStep({ ...NONE_DONE, account: true }, [])).toBe("providers");
    expect(decideFirstRunStep({ ...NONE_DONE, account: true }, ["providers", "github"])).toBe(
      "project",
    );
    expect(decideFirstRunStep({ ...NONE_DONE, account: true, github: true }, [])).toBe("providers");
    expect(
      decideFirstRunStep({ account: true, providers: true, github: false, project: true }, [
        "github",
      ]),
    ).toBe("all-set");

    expect(addPutOffStep(["providers"], "github")).toEqual(["providers", "github"]);
    expect(addPutOffStep(addPutOffStep([], "providers"), "github")).toEqual([
      "providers",
      "github",
    ]);
    const putOff = ["providers"] as const;
    expect(addPutOffStep(putOff, "providers")).toBe(putOff);

    expect(
      buildFirstRunLadder("github", { ...NONE_DONE, account: true }, ["providers"]).map(
        (rung) => rung.status,
      ),
    ).toEqual(["done", "put-off", "now", "next"]);
    expect(
      buildFirstRunLadder("providers", { ...NONE_DONE, account: true, project: true }, []).map(
        (rung) => rung.status,
      ),
    ).toEqual(["done", "now", "next", "done"]);
    expect(
      buildFirstRunLadder(
        "all-set",
        { account: true, providers: true, github: false, project: true },
        ["github"],
      ).map((rung) => rung.status),
    ).toEqual(["done", "done", "put-off", "done"]);
  });
});

describe("buildRoomContents", () => {
  const HERCULE: Assistant = {
    id: "01a06d02-a000-7000-8000-000000000001",
    name: "Hercule",
    systemPrompt: "You are Hercule.",
    providerAccountId: "01a06d02-1000-7000-8000-000000000001",
    harnessId: null,
    permissionProfileId: "01a06d02-3000-7000-8000-000000000001",
    accessMode: "auto-accept-edits",
    model: null,
    disallowedTools: [],
    unenforced: [],
    heartbeat: { enabled: false, schedule: "0 7-23 * * *", prompt: "Check in.", target: "web" },
    rotation: { contextFraction: 0.7, maxContextTokens: 200000, dailyAt: "04:00" },
    reply: "turn-end",
    mainConversationId: "01a06d02-c000-7000-8000-000000000001",
    createdAt: "2026-09-05T09:00:00.000Z",
    updatedAt: "2026-09-05T09:00:00.000Z",
  };
  const ROOM = {
    canSignInOrSetUp: true,
    controllerOnThisMac: true,
    assistants: [HERCULE],
    putOff: [],
  } as const;

  it("populates the room progressively from dimmed empty state to full setup", () => {
    expect(buildRoomContents({ ...NOTHING, ...ROOM, canSignInOrSetUp: false })).toEqual({
      lightsOn: false,
      wing: null,
      yourDesk: false,
      assistant: null,
      triage: null,
      gitHubAccount: null,
    });

    const withRunner = buildRoomContents({ ...NOTHING, ...ROOM, localRunner: BARE });
    expect(withRunner.wing).toEqual({
      runnerName: "moss",
      note: "this Mac",
      deskCount: 0,
      firstThread: null,
    });
    expect(
      buildRoomContents({ ...NOTHING, ...ROOM, localRunner: BARE, controllerOnThisMac: false }).wing
        ?.note,
    ).toBe("");

    const withAccount = buildRoomContents({ ...NOTHING, ...ROOM, setupComplete: true });
    expect(withAccount.lightsOn).toBe(true);
    expect(withAccount.yourDesk).toBe(true);
    expect(withAccount.assistant).toEqual({ id: HERCULE.id, name: "Hercule" });

    expect(buildRoomContents({ ...EVERYTHING, ...ROOM })).toEqual({
      lightsOn: true,
      wing: {
        runnerName: "moss",
        note: "this Mac · 6 desks",
        deskCount: 6,
        firstThread: {
          projectId: "01a06d02-7000-7000-8000-000000000001",
          projectName: "webshop",
        },
      },
      yourDesk: true,
      assistant: { id: HERCULE.id, name: "Hercule" },
      triage: { note: TRIAGE_READING_GITHUB },
      gitHubAccount: "rogier",
    });

    expect(TRIAGE_READING_GITHUB).not.toMatch(/\d/);
    expect(TRIAGE_WITHOUT_CONNECTIONS).not.toMatch(/\d/);
  });

  it("handles desk caps, singular desk wording, put-off triage, oldest assistant, and oldest project", () => {
    expect(
      buildRoomContents({
        ...EVERYTHING,
        ...ROOM,
        controllerOnThisMac: false,
        localRunner: { ...BARE, maxConcurrentSessions: 12 },
      }).wing,
    ).toMatchObject({ deskCount: 8, note: "12 desks" });

    expect(
      buildRoomContents({
        ...EVERYTHING,
        ...ROOM,
        localRunner: { ...BARE, maxConcurrentSessions: 1 },
      }).wing?.note,
    ).toBe("this Mac · 1 desk");

    const noGitHub = buildRoomContents({
      ...EVERYTHING,
      ...ROOM,
      connections: [],
      putOff: ["github"],
    });
    expect(noGitHub.triage).toEqual({ note: TRIAGE_WITHOUT_CONNECTIONS });
    expect(noGitHub.gitHubAccount).toBeNull();

    expect(
      buildRoomContents({
        ...EVERYTHING,
        ...ROOM,
        connections: [{ ...GITHUB, label: "GitHub", displayName: " " }],
      }).gitHubAccount,
    ).toBe("GitHub");

    const newer = { ...HERCULE, name: "Ada", createdAt: "2026-09-06T09:00:00.000Z" };
    expect(
      buildRoomContents({ ...EVERYTHING, ...ROOM, assistants: [newer, HERCULE] }).assistant,
    ).toEqual({ id: HERCULE.id, name: "Hercule" });

    const older = {
      ...buildProject("01a06d02-7000-7000-8000-000000000002", "ops"),
      createdAt: "2026-09-01T09:00:00.000Z",
    };
    expect(
      buildRoomContents({
        ...EVERYTHING,
        ...ROOM,
        projects: [...EVERYTHING.projects, older],
      }).wing?.firstThread?.projectName,
    ).toBe("ops");
    expect(
      buildRoomContents({ ...EVERYTHING, ...ROOM, accounts: [] }).wing?.firstThread,
    ).toBeNull();
  });
});

describe("first-run host, providers step, and all-set recap", () => {
  it("describes the host machine and providers step copy across runner and account states", () => {
    expect(buildFirstRunHost("http://127.0.0.1:4937", null)).toEqual({
      name: "this Mac",
      isThisMac: true,
    });
    expect(buildFirstRunHost("http://build-box:4937", WITH_CLAUDE)).toEqual({
      name: WITH_CLAUDE.name,
      isThisMac: false,
    });
    expect(buildFirstRunHost("http://build-box:4937", null).name).toBe(
      "the machine that runs Hercule",
    );

    const thisMac = { name: "this Mac", isThisMac: true };
    const waiting = buildProvidersStepText(null, thisMac);
    expect(waiting.heading).toBe("Waiting for the runner");
    expect(waiting.subheading).toContain("the one on this Mac hasn’t joined Hercule yet");
    expect(waiting.rows).toEqual([]);

    const empty = buildProvidersStepText(
      buildProviderRows(WITH_CLAUDE, [], PROVIDERS, HARNESSES),
      thisMac,
    );
    expect(empty.heading).toBe("Add an account");
    expect(empty.subheading).toBe(
      "An account is how your agents pay for their models: a subscription you sign in to, or an API key. A sign-in runs on this Mac and stays here.",
    );
    expect(empty.rows).toEqual([]);

    const accounts = [
      buildProviderAccount(ANTHROPIC_IDENTITY),
      buildProviderAccount(OPENAI_IDENTITY),
      buildProviderAccount(ZAI_IDENTITY),
    ];
    const listed = buildProvidersStepText(
      buildProviderRows(WITH_CLAUDE, accounts, PROVIDERS, HARNESSES),
      thisMac,
    );
    expect(listed.heading).toBe("Add an account");
    expect(listed.rows.map((row) => row.name)).toEqual(["Anthropic", "OpenAI", "Z.ai"]);

    expect(buildProvidersStepText([], { name: "moss", isThisMac: false }).subheading).toContain(
      "A sign-in runs on moss and stays there.",
    );
  });

  it("builds all-set recap, account offers, and selects the first GitHub account", () => {
    const projectId = "01a06d02-7000-7000-8000-000000000001";

    expect(
      buildAllSetRecap({
        ...EVERYTHING,
        resources: [
          buildRepo("r1", "git@github.com:rogier/webshop.git", "github.com/rogier/webshop", [
            projectId,
          ]),
        ],
      }),
    ).toEqual({
      hasAccount: true,
      providerNames: "Anthropic · Claude",
      harnessId: "claude-code/claude-code",
      gitHubAccount: "rogier",
      project: { id: projectId, name: "webshop", repository: "rogier/webshop" },
    });

    expect(
      buildAllSetRecap({
        ...EVERYTHING,
        resources: [
          {
            ...buildRepo("r1", "/srv/git/webshop", null, [projectId]),
            label: "webshop on the NAS",
          },
        ],
      }).project?.repository,
    ).toBe("webshop on the NAS");

    const unsigned = buildAllSetRecap({
      ...EVERYTHING,
      accounts: [buildProviderAccount(ANTHROPIC_IDENTITY)],
      connections: [],
      resources: [],
    });
    expect(unsigned.providerNames).toBeNull();
    expect(unsigned.hasAccount).toBe(true);
    expect(unsigned.harnessId).toBe("claude-code/claude-code");
    expect(unsigned.gitHubAccount).toBeNull();
    expect(unsigned.project?.repository).toBeNull();

    const noAccounts = buildAllSetRecap({ ...EVERYTHING, accounts: [], resources: [] });
    expect(noAccounts.hasAccount).toBe(false);
    expect(buildAllSetAccountOffer(noAccounts)).toEqual({
      button: "Add an account",
      line: "Agents need an account before they can take a desk. Add one from your first thread’s draft, and it can start.",
    });
    expect(buildAllSetAccountOffer({ hasAccount: true }).button).toBe("Sign in to an account");

    const older = {
      ...GITHUB,
      id: "c2",
      displayName: "older",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(findGitHubAccount([GITHUB, older])).toBe("rogier");
    expect(findGitHubAccount([{ ...GITHUB, displayName: " ", label: "GitHub" }])).toBe("GitHub");
    expect(findGitHubAccount([{ ...GITHUB, type: "gmail" }])).toBeNull();
  });
});
