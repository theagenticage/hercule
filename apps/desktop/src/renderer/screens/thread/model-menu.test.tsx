/**
 * Tests the model menu's content: on a Draft Thread, Recent and one lane per
 * account with unavailable entries dimmed and a Sign in link; with several
 * Model Profiles, the accordion heads, transitions, filtering, and keyboard
 * navigation; on a started thread, the flat list; and "New" rows with focus
 * restoration after Add / Not now.
 */
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  readThreadConfig,
  type RecentModel,
  type SignInTarget,
  type ThreadCatalogs,
  type ThreadChoice,
  type ThreadConfig,
  type ThreadKind,
} from "@hercule/client-core";
import type { ModelProfile, ProviderAccount, ResolvedModelProfileEntry } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
} from "@hercule/client-core/testing";
import { SIDEBAR_FIXTURE, THREAD_FIXTURES } from "../../app/testing";
import { ModelMenu } from "./model-menu";

const MOSS = SIDEBAR_FIXTURE.runners[0]!;
const CLAUDE = buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: MOSS.id }]);
const CODEX = buildProviderAccount(
  OPENAI_IDENTITY,
  [],
  [{ runnerId: MOSS.id, state: "not-signed-in" }],
);

const claudeEntry = (
  model: string,
  name: string,
  fields: Partial<ResolvedModelProfileEntry> = {},
): ResolvedModelProfileEntry => buildProfileEntry(ANTHROPIC_IDENTITY, model, { name, ...fields });

const SONNET = claudeEntry("claude-sonnet-5", "Claude Sonnet 5");
const OPUS = claudeEntry("claude-opus-5", "Claude Opus 5");
const OPUS_IN_PI = claudeEntry("claude-opus-5", "Claude Opus 5", {
  harnessId: "pi/pi",
  resolvedHarnessId: "pi/pi",
});
const GPT = buildProfileEntry(OPENAI_IDENTITY, "gpt-5.4", {
  name: "GPT-5.4",
  resolvedHarnessId: "codex/codex",
  problem: { reason: "not-signed-in", message: "Not signed in to Codex." },
});

const MAIN: ModelProfile = buildModelProfile(
  [
    buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS]),
    buildProfileSection(OPENAI_IDENTITY, [GPT]),
  ],
  { defaultEntry: { providerAccountId: CLAUDE.id, model: SONNET.model, harnessId: null } },
);

const CONFIG: ThreadConfig = {
  ...readThreadConfig({ kind: "active", session: THREAD_FIXTURES.finished.session }),
  providerAccountId: CLAUDE.id,
  harnessId: null,
  model: SONNET.model,
  runnerId: MOSS.id,
};

const recentOf = (entry: ResolvedModelProfileEntry): RecentModel => ({
  providerAccountId: entry.providerAccountId,
  harnessId: entry.resolvedHarnessId,
  model: entry.model,
});

type SaveProfile = NonNullable<ComponentProps<typeof ModelMenu>["saveProfile"]>;

const renderMenu = ({
  accounts = [CLAUDE, CODEX],
  profiles = [MAIN],
  config = CONFIG,
  kind = "draft",
  recent = [],
  lastOpenProfileId = null,
  saveProfile,
}: {
  readonly accounts?: readonly ProviderAccount[];
  readonly profiles?: readonly ModelProfile[];
  readonly config?: ThreadConfig;
  readonly kind?: ThreadKind;
  readonly recent?: readonly RecentModel[];
  readonly lastOpenProfileId?: string | null;
  readonly saveProfile?: SaveProfile;
} = {}) => {
  const buildCatalogs = (modelProfiles: readonly ModelProfile[]): ThreadCatalogs => ({
    accounts,
    providers: PROVIDERS,
    harnesses: HARNESSES,
    modelProfiles,
    runners: SIDEBAR_FIXTURE.runners,
    thisMacRunnerId: null,
  });
  const onChoose = vi.fn<(choice: ThreadChoice) => void>();
  const onSignIn = vi.fn<(target: SignInTarget) => void>();
  const rememberOpenProfile = vi.fn<(profileId: string) => void>();
  const draw = (modelProfiles: readonly ModelProfile[]) => (
    <ModelMenu
      catalogs={buildCatalogs(modelProfiles)}
      plugins={[]}
      config={config}
      kind={kind}
      runnerId={null}
      timezone="UTC"
      readRecent={() => recent}
      readLastOpenProfileId={() => lastOpenProfileId}
      rememberOpenProfile={rememberOpenProfile}
      onChoose={onChoose}
      onSignIn={onSignIn}
      saveProfile={saveProfile}
    />
  );
  const { rerender } = render(draw(profiles));
  const showProfiles = (next: readonly ModelProfile[]): void => {
    rerender(draw(next));
  };
  return { onChoose, onSignIn, rememberOpenProfile, showProfiles };
};

const readWords = (row: Element): string => {
  const copy = row.cloneNode(true) as Element;
  for (const mark of copy.querySelectorAll("svg")) mark.remove();
  return copy.textContent;
};

const readSections = (): readonly (readonly string[])[] =>
  [...document.querySelectorAll(".pop-sec")].map((section) => [...section.children].map(readWords));

describe("the model menu of a Draft Thread", () => {
  it("lists Recent and account lanes, marks current/default, shows alternate harness and pending accounts, and hides filter for <=8 entries", () => {
    renderMenu({
      recent: [recentOf(OPUS), recentOf(SONNET)],
      config: { ...CONFIG, model: OPUS.model },
    });

    expect(readSections()).toEqual([
      ["Recent", "Claude Opus 5", "Claude Sonnet 5 · default"],
      ["Anthropic", "Claude Sonnet 5 · default", "Claude Opus 5"],
      ["OpenAI", "GPT-5.4not signed in on mossSign in"],
    ]);
    expect(readWords(screen.getAllByRole("button", { current: true })[0]!)).toBe("Claude Opus 5");
    expect(
      screen.getAllByRole("button", { name: "Claude Sonnet 5 · default" }).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("textbox")).toBeNull();
    cleanup();

    const profile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS, OPUS_IN_PI]),
      buildProfileSection(OPENAI_IDENTITY, "pending"),
    ]);
    renderMenu({ profiles: [profile] });
    expect(readSections()).toEqual([
      ["Anthropic", "Claude Sonnet 5", "Claude Opus 5", "Claude Opus 5 · in pi"],
      ["OpenAI", "Reading models…"],
    ]);
  });

  it("emits onChoose for pickable entries and onSignIn (not onChoose) for unavailable entries", async () => {
    const user = userEvent.setup();
    const profile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS_IN_PI]),
      buildProfileSection(OPENAI_IDENTITY, [GPT]),
    ]);
    const { onChoose, onSignIn } = renderMenu({ profiles: [profile] });

    expect(screen.queryByRole("button", { name: /GPT-5.4/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(onSignIn.mock.calls).toEqual([
      [expect.objectContaining({ providerAccountId: CODEX.id, runnerId: MOSS.id })],
    ]);
    expect(onChoose).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Claude Opus 5 · in pi" }));
    expect(onChoose.mock.calls).toEqual([
      [{ kind: "model", providerAccountId: CLAUDE.id, harnessId: "pi/pi", model: OPUS.model }],
    ]);
  });

  it("auto-focuses a filter once the profile holds more than eight entries and narrows every lane", async () => {
    const user = userEvent.setup();
    const many = ["1", "2", "3", "4", "5", "6", "7", "8"].map((version) =>
      claudeEntry(`claude-haiku-${version}`, `Claude Haiku ${version}`),
    );
    const profile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, ...many]),
      buildProfileSection(OPENAI_IDENTITY, [GPT]),
    ]);
    renderMenu({ profiles: [profile] });

    const filter = screen.getByRole("textbox", { name: "Filter models" });
    expect(document.activeElement).toBe(filter);
    await user.type(filter, "haiku 3");

    expect(readSections().slice(1)).toEqual([["Anthropic", "Claude Haiku 3"]]);
  });
});

const HAIKU = claudeEntry("claude-haiku-5", "Claude Haiku 5");
const WORK: ModelProfile = buildModelProfile(
  [buildProfileSection(ANTHROPIC_IDENTITY, [HAIKU]), buildProfileSection(OPENAI_IDENTITY, [GPT])],
  { id: "profile-work", name: "Work" },
);

const holdFold = (): (() => Promise<void>) => {
  let end = (): void => {};
  const finished = new Promise<Animation>((resolve) => {
    end = () => {
      resolve({} as Animation);
    };
  });
  vi.spyOn(Element.prototype, "getAnimations").mockReturnValue([{ finished } as Animation]);
  return async () => {
    end();
    await act(() => finished);
    vi.restoreAllMocks();
  };
};

const readHeads = (): readonly HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>("button[aria-expanded]"),
];

describe("the model menu of a Draft Thread with several Model Profiles", () => {
  it("omits heads for one profile, unfolds the active or remembered profile for several, and scrolls current into view", () => {
    renderMenu({ profiles: [MAIN] });
    expect(readHeads()).toEqual([]);
    cleanup();

    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    renderMenu({ profiles: [MAIN, WORK] });
    const heads = readHeads();
    expect(heads).toEqual([
      screen.getByRole("button", { name: /^Main\s?3$/ }),
      screen.getByRole("button", { name: /^Work\s?2$/ }),
    ]);
    expect(heads.map((head) => head.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
    expect(screen.queryByText("Claude Haiku 5")).toBeNull();
    expect(scrollIntoView.mock.contexts).toEqual([
      screen.getByRole("button", { name: /Claude Sonnet 5/, current: true }),
    ]);
    vi.restoreAllMocks();
    cleanup();

    renderMenu({
      profiles: [MAIN, WORK],
      config: { ...CONFIG, model: "claude-unlisted" },
      lastOpenProfileId: "profile-work",
    });
    expect(readHeads().map((head) => head.getAttribute("aria-expanded"))).toEqual([
      "false",
      "true",
    ]);
    expect(screen.getByText("not signed in on moss")).toBeTruthy();
  });

  it("folds previous profile with inert during transition, switches immediately without animation or under reduced motion, and scopes Recent per profile", async () => {
    const user = userEvent.setup();
    const { onChoose, rememberOpenProfile } = renderMenu({
      profiles: [MAIN, WORK],
      recent: [recentOf(HAIKU), recentOf(OPUS)],
    });
    expect(readSections()[0]).toEqual(["Recent", "Claude Opus 5"]);

    const endFold = holdFold();
    await user.click(screen.getByRole("button", { name: /^Work/ }));
    expect(readHeads().map((head) => head.getAttribute("aria-expanded"))).toEqual([
      "false",
      "true",
    ]);
    expect(screen.getAllByText("Claude Haiku 5").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Claude Opus 5")[0]!.closest("[inert]")).not.toBeNull();
    await endFold();
    expect(screen.queryByText("Claude Opus 5")).toBeNull();
    expect(readSections()[0]).toEqual(["Recent", "Claude Haiku 5"]);
    expect(rememberOpenProfile.mock.calls).toEqual([["profile-work"]]);
    expect(onChoose).not.toHaveBeenCalled();
    cleanup();

    // Without running animation or under prefers-reduced-motion, switches immediately.
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }) as MediaQueryList,
    );
    renderMenu({ profiles: [MAIN, WORK] });
    await user.click(screen.getByRole("button", { name: /^Work/ }));
    expect(screen.getByText("Claude Haiku 5")).toBeTruthy();
    expect(screen.queryByText("Claude Opus 5")).toBeNull();
    vi.restoreAllMocks();
  });

  it("unfolds every profile with a match while filtering, and shows empty state when none match", async () => {
    const user = userEvent.setup();
    const many = ["1", "2", "3", "4", "5", "6", "7", "8"].map((version) =>
      claudeEntry(`claude-haiku-${version}`, `Claude Haiku ${version}`),
    );
    const big = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, many)], {
      id: "profile-big",
      name: "Big",
    });
    renderMenu({ profiles: [MAIN, WORK, big] });

    const filter = screen.getByRole("textbox", { name: "Filter models" });
    await user.type(filter, "haiku");
    expect(readHeads()).toEqual([
      screen.getByRole("button", { name: /^Work\s?2$/, expanded: true }),
      screen.getByRole("button", { name: /^Big\s?8$/, expanded: true }),
    ]);

    await user.clear(filter);
    await user.type(filter, "zzz");
    expect(screen.getByText("No model matches.")).toBeTruthy();
    expect(readHeads()).toEqual([]);
  });

  it("reaches every head and row with the Tab key, and a head opens with Enter", async () => {
    const user = userEvent.setup();
    renderMenu({ profiles: [MAIN, WORK] });

    const stops: (Element | null)[] = [];
    for (let stop = 0; stop < 5; stop += 1) {
      await user.tab();
      stops.push(document.activeElement);
    }

    expect(stops).toEqual([
      screen.getByRole("button", { name: /^Main\s?3$/ }),
      screen.getByRole("button", { name: /Claude Sonnet 5/ }),
      screen.getByRole("button", { name: /Claude Opus 5/ }),
      screen.getByText("Sign in"),
      screen.getByRole("button", { name: /^Work\s?2$/ }),
    ]);
    await user.keyboard("{Enter}");
    expect(document.activeElement?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Claude Haiku 5")).toBeTruthy();
  });

  it("moves through the filter, the heads and the rows with the arrow keys, past rows that fold away", async () => {
    const user = userEvent.setup();
    const many = ["1", "2", "3", "4", "5", "6", "7", "8"].map((version) =>
      claudeEntry(`claude-haiku-${version}`, `Claude Haiku ${version}`),
    );
    const big = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, many)], {
      id: "profile-big",
      name: "Big",
    });
    renderMenu({ profiles: [MAIN, big] });
    const filter = screen.getByRole("textbox", { name: "Filter models" });
    expect(document.activeElement).toBe(filter);

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Main\s?3$/ }));
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Big\s?8$/ }));
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Claude Opus 5/ }));

    const endFold = holdFold();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByText("Claude Opus 5").closest("[inert]")).not.toBeNull();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Claude Haiku 1" }));
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Main\s?3$/ }));
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(filter);
    await endFold();
  });
});

const OPUS_5_6 = {
  model: "claude-opus-5-6",
  name: "Claude Opus 5.6",
  firstSeenAt: `${String(new Date().getUTCFullYear())}-10-26T12:00:00.000Z`,
};

const WITH_NEW_MODEL: ModelProfile = buildModelProfile([
  buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS], { newModels: [OPUS_5_6] }),
  buildProfileSection(OPENAI_IDENTITY, [GPT]),
]);

const findNewRow = (): HTMLElement => document.querySelector<HTMLElement>(".line--new")!;
const SAVE_AT_ONCE: SaveProfile = () => Promise.resolve();

describe("the model menu of a thread that has started", () => {
  it("lists the thread's account and harness flat with a note, omits New rows, and emits onChoose", async () => {
    const user = userEvent.setup();
    const { onChoose } = renderMenu({
      profiles: [WITH_NEW_MODEL],
      kind: "active",
      recent: [recentOf(OPUS)],
    });

    expect(readSections()).toEqual([["Claude Sonnet 5", "Claude Opus 5"]]);
    expect(screen.getByText("Other models start a new thread.")).toBeTruthy();
    expect(findNewRow()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Claude Opus 5" }));
    expect(onChoose.mock.calls).toEqual([
      [
        {
          kind: "model",
          providerAccountId: CLAUDE.id,
          harnessId: ANTHROPIC_IDENTITY.harnessId,
          model: OPUS.model,
        },
      ],
    ]);
  });
});

describe("the New rows of a Draft Thread's menu", () => {
  it("renders first in its lane with tooltip, omits buttons without saveProfile, and emits Add / Not now edits", async () => {
    const user = userEvent.setup();
    renderMenu({ profiles: [WITH_NEW_MODEL] });
    expect(findNewRow().textContent).toBe("NewClaude Opus 5.6 · arrived 26 Oct");
    expect(within(findNewRow()).queryAllByRole("button")).toEqual([]);
    cleanup();

    const saveProfile = vi.fn<SaveProfile>(() => Promise.resolve());
    const { onChoose } = renderMenu({ profiles: [WITH_NEW_MODEL], saveProfile });

    expect(readSections()[0]).toEqual([
      "Anthropic",
      "NewClaude Opus 5.6 · arrived 26 OctAdd",
      "Claude Sonnet 5",
      "Claude Opus 5",
    ]);
    expect(findNewRow().querySelector("[title]")!.getAttribute("title")).toBe(
      "Claude Opus 5.6 · arrived 26 Oct",
    );
    await user.click(screen.getByText("Claude Opus 5.6"));
    expect(onChoose).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Add Claude Opus 5.6" }));
    const dismiss = screen.getByRole("button", { name: "Not now: Claude Opus 5.6" });
    expect(dismiss.getAttribute("title")).toBe("Not now");
    await user.click(dismiss);

    const [added, dismissed] = saveProfile.mock.calls.map(([change]) =>
      "newModelEdit" in change ? change.newModelEdit : null,
    );
    const edit = { providerAccountId: CLAUDE.id, model: OPUS_5_6.model };
    expect(added).toEqual({ action: "add", ...edit });
    expect(dismissed).toEqual({ action: "dismiss", ...edit });
  });

  it("keeps row buttons focusable but inert while saving, shows refusal under the lane, and preserves focus", async () => {
    const user = userEvent.setup();
    let refuse: (error: Error) => void = () => undefined;
    const saveProfile = vi.fn<SaveProfile>(
      () =>
        new Promise<void>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    renderMenu({ profiles: [WITH_NEW_MODEL], saveProfile });

    await user.click(screen.getByRole("button", { name: "Add Claude Opus 5.6" }));
    const addButton = screen.getByRole("button", { name: "Add Claude Opus 5.6" });
    const dismissButton = screen.getByRole("button", { name: "Not now: Claude Opus 5.6" });
    for (const button of [addButton, dismissButton]) {
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.hasAttribute("data-unready")).toBe(true);
    }
    expect(document.activeElement).toBe(addButton);
    await user.keyboard("{Enter}");
    expect(saveProfile).toHaveBeenCalledTimes(1);

    refuse(new Error("pi does not list Claude Opus 5.6."));

    const lane = findNewRow().closest(".pop-sec")!;
    await waitFor(() => {
      expect(within(lane as HTMLElement).getByRole("alert").textContent).toBe(
        "The change was not saved. pi does not list Claude Opus 5.6.",
      );
    });
    expect(addButton.hasAttribute("aria-disabled")).toBe(false);
    expect(document.activeElement).toBe(addButton);
  });
});

const OPUS_5_7 = { ...OPUS_5_6, model: "claude-opus-5-7", name: "Claude Opus 5.7" };

describe("the focus after a New row leaves the menu", () => {
  const buildProfile = (
    entries: readonly ResolvedModelProfileEntry[],
    newModels: readonly (typeof OPUS_5_6)[],
  ): ModelProfile =>
    buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, entries, { newModels }),
      buildProfileSection(OPENAI_IDENTITY, [GPT]),
    ]);

  const renderMenuThatRedraws = (before: ModelProfile, after: () => ModelProfile) => {
    let show: (profiles: readonly ModelProfile[]) => void = () => undefined;
    const menu = renderMenu({
      profiles: [before],
      saveProfile: () => {
        show([after()]);
        return Promise.resolve();
      },
    });
    show = menu.showProfiles;
    return menu;
  };

  it("moves focus to the added entry after Add, matching alternate harness and exact model slug", async () => {
    const user = userEvent.setup();
    const inPi = claudeEntry(OPUS_5_6.model, OPUS_5_6.name, {
      harnessId: "pi/pi",
      resolvedHarnessId: "pi/pi",
    });
    renderMenuThatRedraws(buildProfile([SONNET, OPUS], [OPUS_5_6]), () =>
      buildProfile([SONNET, OPUS, inPi], []),
    );
    await user.click(screen.getByRole("button", { name: "Add Claude Opus 5.6" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Claude Opus 5.6 · in pi" }),
      );
    });
    cleanup();

    const foo = { ...OPUS_5_6, model: "foo", name: "Foo" };
    const vendorFoo = claudeEntry("vendor/foo", "Vendor Foo");
    renderMenuThatRedraws(buildProfile([vendorFoo], [foo]), () =>
      buildProfile([vendorFoo, claudeEntry("foo", "Foo")], []),
    );
    await user.click(screen.getByRole("button", { name: "Add Foo" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Foo" }));
    });
  });

  it("moves focus to the next New row or first entry after Not now, and does not steal focus if the user moved on", async () => {
    const user = userEvent.setup();
    let dismissals = 0;
    renderMenuThatRedraws(buildProfile([SONNET, OPUS], [OPUS_5_6, OPUS_5_7]), () => {
      dismissals += 1;
      return buildProfile([SONNET, OPUS], dismissals === 1 ? [OPUS_5_7] : []);
    });

    await user.click(screen.getByRole("button", { name: "Not now: Claude Opus 5.6" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Add Claude Opus 5.7" }),
      );
    });

    await user.click(screen.getByRole("button", { name: "Not now: Claude Opus 5.7" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Claude Sonnet 5" }));
    });
    cleanup();

    const menu = renderMenu({ profiles: [WITH_NEW_MODEL], saveProfile: SAVE_AT_ONCE });
    await user.click(screen.getByRole("button", { name: "Add Claude Opus 5.6" }));
    await user.click(screen.getByRole("button", { name: "Claude Sonnet 5" }));
    menu.showProfiles([WITH_NEW_MODEL]);
    (document.activeElement as HTMLElement).blur();
    menu.showProfiles([
      buildProfile([SONNET, OPUS, claudeEntry(OPUS_5_6.model, OPUS_5_6.name)], []),
    ]);
    expect(document.activeElement).toBe(document.body);
  });
});
