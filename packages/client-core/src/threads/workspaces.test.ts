/**
 * Tests naming the workspaces a thread works in, and picking the one it opens
 * in.
 *
 * These tests cover what `composer-fields.test.ts` does not: the two kinds of
 * workspace name (a branch, or the repo and runner of a main workspace), and
 * the lead sentences for repos that no runner has cloned yet. Such a repo has
 * no known branch, so the branch clause is left out rather than filled with a
 * word for "unknown".
 */
import { describe, expect, it } from "vitest";
import {
  findBaseBranch,
  buildComposerPlaceholder,
  decideDefaultWorkspacePick,
  parsePreferredWorkspace,
  findDraftSubject,
  buildPickKey,
  findReadyPrimary,
  formatRepoName,
  setWorkspaceStartingRevision,
  joinLabelText,
  formatWorkspaceLabel,
  buildWorkspaceLabelParts,
  joinPhraseText,
  buildWorkspaceLead,
  formatWorkspaceName,
} from "./workspaces";
import { pickProjectTone } from "./tone";
import {
  COVE,
  INFRA,
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildCheckout,
  buildRepo,
  buildWorkspace,
} from "./workspaces.testing";

describe("workspaces", () => {
  it("formats repo names, workspace names, labels, and split label parts", () => {
    expect(formatRepoName(WEBSHOP)).toBe("webshop");
    expect(
      formatRepoName({
        ...buildRepo("res-mail", null, null),
        kind: "mailbox",
        label: "work inbox",
      }),
    ).toBe("work inbox");
    expect(formatRepoName(undefined)).toBe("the repo");

    expect(formatWorkspaceName(THREAD_3F1)).toBe("hercule/thread-3f1");
    expect(formatWorkspaceLabel(PRIMARY, [WEBSHOP], [MOSS])).toBe("webshop · moss");
    expect(formatWorkspaceLabel(PRIMARY, [WEBSHOP], [])).toBe("webshop · unknown machine");

    expect(buildWorkspaceLabelParts(PRIMARY, [WEBSHOP], [MOSS])).toEqual({
      clip: "webshop",
      keep: " · moss",
    });
    expect(buildWorkspaceLabelParts(THREAD_3F1, [WEBSHOP], [MOSS])).toEqual({
      clip: "hercule/thread-3f1",
      keep: "",
    });
    expect(joinLabelText(buildWorkspaceLabelParts(PRIMARY, [WEBSHOP], [MOSS]))).toBe(
      "webshop · moss",
    );
  });

  it("finds ready primary workspaces and base branches across runners and workspace states", () => {
    expect(findReadyPrimary([PRIMARY, THREAD_3F1], WEBSHOP.id, MOSS.id)?.id).toBe(PRIMARY.id);
    expect(findReadyPrimary([PRIMARY], WEBSHOP.id, "r-cove")).toBeUndefined();
    expect(
      findReadyPrimary([{ ...PRIMARY, status: "provisioning" }], WEBSHOP.id, MOSS.id),
    ).toBeUndefined();

    const elsewhere = buildWorkspace({
      id: "ws-cove",
      runnerId: COVE.id,
      checkouts: [buildCheckout(WEBSHOP.id, "main", "trunk")],
    });
    expect(findBaseBranch([elsewhere, PRIMARY], WEBSHOP.id, MOSS.id)).toBe("main");
    expect(findBaseBranch([THREAD_3F1], WEBSHOP.id, COVE.id)).toBe("main");
    expect(findBaseBranch([{ ...PRIMARY, status: "failed" }], WEBSHOP.id, MOSS.id)).toBeNull();
    expect(findBaseBranch([{ ...PRIMARY, status: "deleted" }], WEBSHOP.id, MOSS.id)).toBeNull();
    expect(findBaseBranch([PRIMARY], INFRA.id, MOSS.id)).toBeNull();
  });

  it("keys workspace picks and updates starting revision only for single-repo ephemeral picks", () => {
    expect(buildPickKey({ kind: "primary", resourceId: WEBSHOP.id, branch: "release/2.4" })).toBe(
      buildPickKey({ kind: "primary", resourceId: WEBSHOP.id }),
    );
    expect(
      new Set([
        buildPickKey({ kind: "none" }),
        buildPickKey({ kind: "ephemeral", checkouts: [] }),
        buildPickKey({ kind: "primary", resourceId: WEBSHOP.id }),
        buildPickKey({ kind: "existing", workspaceId: THREAD_3F1.id }),
      ]).size,
    ).toBe(4);

    expect(
      setWorkspaceStartingRevision({ kind: "primary", resourceId: WEBSHOP.id }, "release/2.4"),
    ).toEqual({
      kind: "primary",
      resourceId: WEBSHOP.id,
    });
    expect(
      setWorkspaceStartingRevision(
        { kind: "ephemeral", checkouts: [{ resourceId: WEBSHOP.id }] },
        "release/2.4",
      ),
    ).toEqual({
      kind: "ephemeral",
      checkouts: [
        { resourceId: WEBSHOP.id, startingRevision: { kind: "remote", branch: "release/2.4" } },
      ],
    });
    const many = {
      kind: "ephemeral" as const,
      checkouts: [{ resourceId: WEBSHOP.id }, { resourceId: INFRA.id }],
    };
    expect(setWorkspaceStartingRevision(many, "main")).toEqual(many);
    expect(
      setWorkspaceStartingRevision({ kind: "existing", workspaceId: THREAD_3F1.id }, "main"),
    ).toEqual({
      kind: "existing",
      workspaceId: THREAD_3F1.id,
    });
    expect(setWorkspaceStartingRevision({ kind: "none" }, "main")).toEqual({ kind: "none" });
  });

  it("resolves draft subjects, default workspace picks, and stored preference parsing", () => {
    const PROJECTS = [OPS_PROJECT, WEBSHOP_PROJECT];
    expect(
      findDraftSubject(
        { kind: "existing", workspaceId: THREAD_3F1.id },
        [THREAD_3F1],
        WEBSHOP_PROJECT.id,
        PROJECTS,
      ),
    ).toEqual({ label: "hercule/thread-3f1", projectId: null, tone: null });
    expect(
      findDraftSubject(
        { kind: "primary", resourceId: WEBSHOP.id },
        [PRIMARY],
        WEBSHOP_PROJECT.id,
        PROJECTS,
      ),
    ).toEqual({
      label: "webshop",
      projectId: WEBSHOP_PROJECT.id,
      tone: pickProjectTone(WEBSHOP_PROJECT.id, PROJECTS),
    });
    expect(findDraftSubject({ kind: "none" }, [], null, PROJECTS)).toBeNull();

    expect(decideDefaultWorkspacePick([], "primary")).toEqual({ kind: "none" });
    expect(decideDefaultWorkspacePick([INFRA, WEBSHOP], "primary")).toEqual({
      kind: "primary",
      resourceId: INFRA.id,
    });
    expect(parsePreferredWorkspace("none")).toBeNull();
    expect(parsePreferredWorkspace(undefined)).toBeNull();
    expect(parsePreferredWorkspace("primary")).toBe("primary");
    expect(parsePreferredWorkspace("ephemeral")).toBe("ephemeral");
    expect(decideDefaultWorkspacePick([WEBSHOP], parsePreferredWorkspace("none"))).toEqual({
      kind: "ephemeral",
      checkouts: [{ resourceId: WEBSHOP.id }],
    });
  });

  it("builds composer placeholders for drafts, joined workspaces, active threads, busy turns, and read-only threads", () => {
    const buildPlaceholder = (over: Partial<Parameters<typeof buildComposerPlaceholder>[0]> = {}) =>
      buildComposerPlaceholder({
        readOnly: null,
        busy: false,
        active: false,
        pick: { kind: "none" },
        workspaces: [THREAD_3F1],
        ...over,
      });

    expect(buildPlaceholder()).toBe("Say what you want done…");
    expect(buildPlaceholder({ pick: { kind: "existing", workspaceId: THREAD_3F1.id } })).toBe(
      "Say what this thread should do in hercule/thread-3f1…",
    );
    expect(buildPlaceholder({ active: true })).toBe("Reply…");
    expect(buildPlaceholder({ active: true, busy: true })).toBe("Queued until the turn finishes…");
    expect(buildPlaceholder({ active: true, readOnly: "its runner is gone" })).toBe(
      "This thread can't be resumed: its runner is gone.",
    );
  });

  it("builds workspace lead phrases for uncloned repos, mono branches, multi-repo worktrees, and missing workspaces", () => {
    const reading = { resources: [WEBSHOP, INFRA], workspaces: [PRIMARY], machine: "moss" };
    const readLeadText = (...args: Parameters<typeof buildWorkspaceLead>): string =>
      joinPhraseText(buildWorkspaceLead(...args));

    expect(
      readLeadText({ kind: "primary", resourceId: INFRA.id }, { ...reading, runnerId: MOSS.id }),
    ).toBe(
      "It works in the main workspace of ops-infra on moss. You and the agent share the files.",
    );
    expect(
      buildWorkspaceLead(
        { kind: "primary", resourceId: WEBSHOP.id },
        { ...reading, runnerId: MOSS.id },
      ),
    ).toContainEqual({ text: "main", mono: true });
    expect(
      readLeadText(
        { kind: "ephemeral", checkouts: [{ resourceId: INFRA.id }] },
        { ...reading, runnerId: MOSS.id },
      ),
    ).toBe("It gets its own worktree of ops-infra, on a new branch from remote default.");
    expect(
      readLeadText(
        { kind: "ephemeral", checkouts: [{ resourceId: WEBSHOP.id }, { resourceId: INFRA.id }] },
        { ...reading, runnerId: MOSS.id },
      ),
    ).toBe("It gets a worktree of each repo, side by side, each on a new branch.");
    expect(
      readLeadText({ kind: "existing", workspaceId: "ws-gone" }, { ...reading, runnerId: null }),
    ).toContain("that workspace");
  });
});
