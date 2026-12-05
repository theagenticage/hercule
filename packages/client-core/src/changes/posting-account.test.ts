import { describe, expect, it } from "vitest";
import {
  CHOOSE_A_POSTING_ACCOUNT,
  DEFAULT_POSTING_ACCOUNT_UNUSABLE,
  REPOSITORY_POSTING_ACCOUNT_UNUSABLE,
  type Connection,
  type Resource,
} from "@hercule/contract";
import { buildRepo } from "../threads/workspaces.testing";
import { choosePostingAccount } from "./posting-account";

const buildConnection = (id: string, fields: Partial<Connection> = {}): Connection => ({
  id,
  type: "github/github",
  label: id,
  displayName: `login-${id}`,
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: "2026-10-02T08:15:00.000Z",
  updatedAt: "2026-10-02T08:15:00.000Z",
  ...fields,
});

const REMOTE = "github.com/acme/shop";

/** The repo Resource of `REMOTE`, designating `connectionId`. */
const buildShop = (connectionId: string | null): Resource => ({
  ...buildRepo("r-shop", `https://${REMOTE}`, REMOTE, []),
  connectionId,
});

describe("choosePostingAccount", () => {
  const work = buildConnection("work");
  const personal = buildConnection("personal");

  it("names the repository's account over the user's default", () => {
    expect(choosePostingAccount([work, personal], [buildShop("work")], REMOTE, "personal")).toEqual(
      { login: "login-work" },
    );
  });

  it("names the user's default when the repository designates none or has no Resource", () => {
    expect(choosePostingAccount([work, personal], [buildShop(null)], REMOTE, "personal")).toEqual({
      login: "login-personal",
    });
    expect(choosePostingAccount([work, personal], [], REMOTE, "personal")).toEqual({
      login: "login-personal",
    });
  });

  it("says why when the repository's account cannot post, and never names the default", () => {
    const broken = buildConnection("work", { status: "needs-reauth" });
    expect(
      choosePostingAccount([broken, personal], [buildShop("work")], REMOTE, "personal"),
    ).toEqual({ refusal: REPOSITORY_POSTING_ACCOUNT_UNUSABLE });
  });

  it("says why when the default cannot post, and names no other account", () => {
    const disabled = buildConnection("personal", { status: "disabled" });
    expect(choosePostingAccount([work, disabled], [], REMOTE, "personal")).toEqual({
      refusal: DEFAULT_POSTING_ACCOUNT_UNUSABLE,
    });
  });

  it("counts only a GitHub Connection that is connected or in error", () => {
    const linear = buildConnection("linear", { type: "linear/linear" });
    expect(choosePostingAccount([linear], [], REMOTE, "linear")).toEqual({
      refusal: DEFAULT_POSTING_ACCOUNT_UNUSABLE,
    });
    const erring = buildConnection("personal", { status: "error" });
    expect(choosePostingAccount([erring], [], REMOTE, "personal")).toEqual({
      login: "login-personal",
    });
  });

  it("asks for an account when neither the repository nor the user names one, even with one account", () => {
    expect(choosePostingAccount([work], [buildShop(null)], REMOTE, null)).toEqual({
      refusal: CHOOSE_A_POSTING_ACCOUNT,
    });
    expect(choosePostingAccount([work], [], undefined, undefined)).toEqual({
      refusal: CHOOSE_A_POSTING_ACCOUNT,
    });
  });
});
