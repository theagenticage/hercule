import { describe, expect, it } from "vitest";
import {
  CHOOSE_A_POSTING_ACCOUNT,
  DEFAULT_POSTING_ACCOUNT_UNUSABLE,
  type Connection,
} from "@hercule/contract";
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

describe("choosePostingAccount", () => {
  it("names the default account's login", () => {
    const connections = [buildConnection("a"), buildConnection("b", { status: "error" })];
    expect(choosePostingAccount(connections, "b")).toEqual({ login: "login-b" });
  });

  it("names the only GitHub account that can post when no default is set", () => {
    const connections = [
      buildConnection("a"),
      buildConnection("b", { status: "disabled" }),
      buildConnection("c", { status: "needs-reauth" }),
      buildConnection("d", { type: "linear/linear" }),
    ];
    expect(choosePostingAccount(connections, null)).toEqual({ login: "login-a" });
    expect(choosePostingAccount(connections, undefined)).toEqual({ login: "login-a" });
  });

  it("says why when the default cannot post, and names no other account", () => {
    const connections = [buildConnection("a"), buildConnection("b", { status: "disabled" })];
    expect(choosePostingAccount(connections, "b")).toEqual({
      refusal: DEFAULT_POSTING_ACCOUNT_UNUSABLE,
    });
  });

  it("asks for a default when no default is set and not exactly one account can post", () => {
    expect(choosePostingAccount([], null)).toEqual({ refusal: CHOOSE_A_POSTING_ACCOUNT });
    expect(choosePostingAccount([buildConnection("a"), buildConnection("b")], null)).toEqual({
      refusal: CHOOSE_A_POSTING_ACCOUNT,
    });
  });
});
