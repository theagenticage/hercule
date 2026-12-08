import { describe, expect, it } from "vitest";
import { ApiError } from "../errors";
import {
  ADDRESS_FIELD_HINT,
  decideTokenFormEntry,
  describeSignInHeading,
  describeTokenForm,
  describeToolNamePreview,
  readAddForm,
  readFieldIssues,
  readTokenField,
  suggestServerName,
} from "./add-by-url";
import { buildServer } from "./testing";
import type { ServerOutcome, UrlServerAttemptState } from "./url-server-attempt";

describe("add-by-url form, token, and validation helpers", () => {
  it("suggests normalized server names from URLs and returns null for invalid or generic hosts", () => {
    const validCases: Array<[string, string]> = [
      ["https://mcp.notion.com/mcp", "notion"],
      ["https://www.example.com", "example"],
      ["https://api.mcp.linear.app/sse", "linear"],
      ["https://MCP.Sentry.dev./mcp", "sentry"],
      ["  https://mcp.notion.com/mcp  ", "notion"],
      ["http://localhost:8080/mcp", "localhost"],
      ["http://192.168.0.1/mcp", "192"],
      ["https://my-docs.example.com", "my_docs"],
      ["https://a-very-long-company-name.example.com", "a_very_long_comp"],
      ["https://abcdefghijklmno-pq.example.com", "abcdefghijklmno"],
    ];
    for (const [address, name] of validCases) {
      expect(suggestServerName(address), address).toBe(name);
    }

    const nullCases: Array<[string, string]> = [
      ["nothing typed", ""],
      ["text that is not an address", "notion"],
      ["non-http scheme", "ftp://mcp.notion.com"],
      ["generic labels only", "https://mcp.www.api/x"],
      ["reserved name", "https://hercule.example.com"],
    ];
    for (const [label, address] of nullCases) {
      expect(suggestServerName(address), label).toBeNull();
    }

    expect(describeToolNamePreview("notion")).toEqual([
      { text: "Agents see its tools as ", code: false },
      { text: "mcp__tools__notion__<tool>", code: true },
    ]);
    expect(describeToolNamePreview("")[1]).toEqual({
      text: "mcp__tools__<name>__<tool>",
      code: true,
    });
    expect(ADDRESS_FIELD_HINT).toContain("token field");
    expect(ADDRESS_FIELD_HINT).toContain("leave it out of the address");
  });

  it("reads add form state, tracks typed vs suggested name, trims address, and validates names", () => {
    const ADDRESS = "https://mcp.notion.com/mcp";
    expect(readAddForm({ address: ADDRESS, typedName: null })).toMatchObject({
      name: "notion",
      nameIssue: null,
      createName: undefined,
      createAddress: ADDRESS,
      canSubmit: true,
    });
    expect(readAddForm({ address: "https://mcp.linear.app/sse", typedName: null }).name).toBe(
      "linear",
    );

    const typed = readAddForm({ address: "https://mcp.linear.app/sse", typedName: "wiki" });
    expect(typed).toMatchObject({ name: "wiki", createName: "wiki", canSubmit: true });
    expect(typed.preview[1]?.text).toBe("mcp__tools__wiki__<tool>");

    expect(readAddForm({ address: ADDRESS, typedName: "  " })).toMatchObject({
      name: "notion",
      createName: undefined,
    });

    for (const typedName of ["Wiki", "my-wiki", "hercule", "a__b", "a-very-long-company-name"]) {
      const form = readAddForm({ address: ADDRESS, typedName });
      expect(form.nameIssue, typedName).toContain("lowercase letters, digits and single _");
      expect(form.canSubmit, typedName).toBe(false);
    }

    expect(readAddForm({ address: "  ", typedName: null }).canSubmit).toBe(false);
    expect(readAddForm({ address: "http://localhost:8080/mcp", typedName: null })).toMatchObject({
      canSubmit: true,
      name: "localhost",
    });
    expect(readAddForm({ address: "notion", typedName: null })).toMatchObject({
      canSubmit: true,
      name: "",
      createName: undefined,
    });
    expect(readAddForm({ address: `  ${ADDRESS}\n`, typedName: null }).createAddress).toBe(ADDRESS);
  });

  it("validates token fields and maps API validation issues to form fields", () => {
    expect(readTokenField("")).toEqual({ issue: null, canSubmit: false });
    expect(readTokenField("sk_live-1234.abcd~+/=")).toEqual({ issue: null, canSubmit: true });
    for (const token of ["short", "Bearer abcdefghijk", "has space inside"]) {
      const { issue, canSubmit } = readTokenField(token);
      expect(canSubmit, token).toBe(false);
      expect(issue, token).toContain("A token is at least 8 printable characters");
    }

    expect(
      readFieldIssues(
        new ApiError("validation", "Invalid.", {
          issues: [
            { path: ["source", "url"], message: "Not an address." },
            { path: ["source", "name"], message: "No usable name." },
            { path: ["token"], message: "Bad token." },
            { path: ["source"], message: "Something else." },
          ],
        }),
      ),
    ).toEqual({
      address: "Not an address.",
      name: "No usable name.",
      token: "Bad token.",
      other: "Something else.",
    });
    expect(readFieldIssues(new ApiError("conflict", "Taken."))).toBeUndefined();
    expect(readFieldIssues(new Error("offline"))).toBeUndefined();
  });
});

describe("decideTokenFormEntry and describeTokenForm", () => {
  const urlServer = (
    signIn: "none" | "token" | "oauth",
    signInOffered: "token" | "oauth" | null,
    overrides = {},
  ) =>
    buildServer("s-docs", "docs", "", {
      source: { kind: "url", url: "https://docs.example.com/mcp", signIn, signInOffered },
      ...overrides,
    });

  it("keeps opening entry until a refused write selects replace-token or sign-in-again", () => {
    const following = (outcome: ServerOutcome): UrlServerAttemptState => ({
      kind: "following",
      mcpServerId: "s-docs",
      server: null,
      outcome,
      problem: null,
      check: { busy: false, error: null },
    });
    const needsToken = (refusedWrite: "token" | "sign-in" | null) =>
      following({ kind: "needs-token", detail: "No.", refusedWrite });

    for (const entry of ["replace-token", "sign-in-again", "sign-in"] as const) {
      expect(decideTokenFormEntry({ kind: "form", problem: null }, entry)).toBe(entry);
      expect(decideTokenFormEntry(needsToken(null), entry)).toBe(entry);
      expect(decideTokenFormEntry(following({ kind: "checking" }), entry)).toBe(entry);
      expect(decideTokenFormEntry(needsToken("token"), entry)).toBe("replace-token");
      expect(decideTokenFormEntry(needsToken("sign-in"), entry)).toBe("sign-in-again");
    }
  });

  it("describes token vs browser sign-in forms, headings, entry overrides, problems, and disabled note", () => {
    expect(describeTokenForm(urlServer("none", "token", { status: "needs-sign-in" }))).toEqual({
      intro: "This server needs a token.",
      method: "token",
      problemText: undefined,
      browser: null,
      note: "Kept on the controller. It never reaches a runner.",
      offNote: null,
      submitLabel: "Save token",
    });
    expect(describeTokenForm(urlServer("token", "token", { status: "needs-sign-in" })).intro).toBe(
      "The server refused its token. Paste a new one.",
    );

    const oauthNew = describeTokenForm(urlServer("none", "oauth", { status: "needs-sign-in" }));
    expect(oauthNew.browser).toEqual({
      intro: "This server signs in through your browser.",
      label: "Sign in with your browser",
      pasteToggle: "Paste a token instead",
    });
    expect(oauthNew.intro).toBe("Paste a token, if the service gives you one.");
    expect(oauthNew.intro).not.toMatch(/sign(ing)? in/i);

    expect(describeTokenForm(urlServer("oauth", "oauth")).browser).not.toBeNull();
    expect(describeTokenForm(urlServer("token", "token")).browser).toBeNull();
    expect(describeTokenForm(urlServer("none", null)).browser).toBeNull();

    const refusedWithOauth = describeTokenForm(
      urlServer("token", "oauth", { status: "needs-sign-in" }),
    );
    const replacingWithOauth = describeTokenForm(urlServer("token", "oauth"));
    expect(refusedWithOauth).toMatchObject({
      method: "token",
      intro: "The server refused its token. Paste a new one.",
    });
    expect(replacingWithOauth).toMatchObject({
      method: "token",
      intro: "Paste a new token. It replaces the one this server holds.",
    });
    expect(refusedWithOauth.browser).not.toBeNull();
    expect(replacingWithOauth.browser).not.toBeNull();

    expect(describeTokenForm(urlServer("oauth", "oauth", { status: "needs-sign-in" })).method).toBe(
      "browser",
    );
    expect(describeTokenForm(urlServer("none", "oauth", { status: "needs-sign-in" })).method).toBe(
      "browser",
    );
    expect(describeTokenForm(urlServer("oauth", "oauth")).method).toBe("browser");

    const signedInSince = urlServer("oauth", "oauth");
    expect(describeTokenForm(signedInSince, null, "replace-token").method).toBe("token");
    expect(describeTokenForm(signedInSince).method).toBe("browser");
    const tokenSince = urlServer("token", "oauth");
    expect(describeTokenForm(tokenSince, null, "sign-in-again").method).toBe("browser");
    expect(describeTokenForm(tokenSince, null, "sign-in").method).toBe("token");

    expect(
      describeTokenForm(signedInSince, { kind: "failed", message: "offline" }, "sign-in-again")
        .method,
    ).toBe("token");
    expect(describeTokenForm(urlServer("token", "token"), null, "sign-in-again")).toMatchObject({
      method: "token",
      browser: null,
    });

    const oauthNeeds = urlServer("none", "oauth", { status: "needs-sign-in" });
    expect(
      describeTokenForm(oauthNeeds, {
        kind: "sign-in-unsupported",
        message: "No browser here. Paste a token instead.",
      }),
    ).toMatchObject({
      browser: null,
      method: "token",
      problemText: "No browser here. Paste a token instead.",
      intro: "This server needs a token.",
    });
    expect(
      describeTokenForm(oauthNeeds, {
        kind: "invalid",
        issues: { address: null, name: null, token: "Too short.", other: "Also this." },
      }),
    ).toMatchObject({ method: "token", problemText: "Too short. Also this." });
    expect(describeTokenForm(oauthNeeds, { kind: "failed", message: "offline" })).toMatchObject({
      method: "token",
      problemText: "offline",
    });
    expect(describeTokenForm(oauthNeeds, null).method).toBe("browser");

    expect(describeSignInHeading(urlServer("none", "token", { status: "needs-sign-in" }))).toBe(
      "Sign in to docs",
    );
    expect(describeSignInHeading(urlServer("oauth", "oauth"))).toBe("Sign in to docs");
    expect(describeSignInHeading(urlServer("token", "token"))).toBe("Replace the token of docs");

    expect(describeTokenForm(urlServer("token", "token")).intro).toBe(
      "Paste a new token. It replaces the one this server holds.",
    );
    expect(describeTokenForm(urlServer("token", "token", { enabled: false })).offNote).toBe(
      "This server is switched off. The token is saved, and checking runs when it is switched on.",
    );
  });
});
