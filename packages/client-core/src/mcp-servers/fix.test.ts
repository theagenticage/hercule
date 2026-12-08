import { describe, expect, it } from "vitest";
import { buildMcpWarningLine, decideStatusBand, decideWarningFix } from "./fix";
import type { McpServerWarningEntry } from "./fix";
import { SENTRY_WORK, buildServer, buildViews } from "./testing";
import { buildMcpServerViews } from "./views";

const VIEWS = buildViews([SENTRY_WORK]);

/** A server added by URL, which has no Connection to reconnect. */
const DOCS = buildServer("s-docs", "docs", "", {
  source: {
    kind: "url",
    url: "https://docs.example.com/mcp",
    signIn: "token",
    signInOffered: "token",
  },
  status: "needs-sign-in",
  statusDetail: "The server refused the token.",
});
const URL_VIEWS = buildViews([DOCS]);

const warn = (reason: McpServerWarningEntry["reason"], mcpServerId = "s-work") => ({
  mcpServerId,
  reason,
});

describe("decideWarningFix and buildMcpWarningLine", () => {
  it("picks reconnect, sign-in, open-server, or null across warning reasons, URL servers, and missing records", () => {
    expect(decideWarningFix(warn("needs-sign-in"), VIEWS)).toEqual({
      kind: "reconnect",
      connectionId: "c-work",
      label: "Reconnect Sentry · work",
    });

    for (const reason of ["unreachable", "error", "switched-off"] as const) {
      expect(decideWarningFix(warn(reason), VIEWS), reason).toEqual({
        kind: "open-server",
        mcpServerId: "s-work",
        label: "Open server",
      });
    }

    for (const reason of [
      "runner-too-old",
      "harness-unsupported",
      "missing-grant",
      "checking",
      "not-in-list",
      "timed-out",
    ] as const) {
      expect(decideWarningFix(warn(reason), VIEWS), reason).toBeNull();
    }

    expect(decideWarningFix(warn("needs-sign-in", "s-docs"), URL_VIEWS)).toEqual({
      kind: "sign-in",
      mcpServerId: "s-docs",
      label: "Sign in…",
    });
    expect(decideWarningFix(warn("unreachable", "s-docs"), URL_VIEWS)).toEqual({
      kind: "open-server",
      mcpServerId: "s-docs",
      label: "Open server",
    });
    expect(decideWarningFix(warn("needs-sign-in", "s-gone"), VIEWS)).toBeNull();
    expect(
      decideWarningFix(warn("needs-sign-in"), buildMcpServerViews([SENTRY_WORK], [], [])),
    ).toBeNull();
  });

  it("builds warning line tone and ordered fixes, or quiet when no entry has a fix", () => {
    const line = buildMcpWarningLine(
      [warn("missing-grant"), warn("error"), warn("needs-sign-in")],
      VIEWS,
    );
    expect(line.tone).toBe("fail");
    expect(line.fixes.map(({ key, fix }) => [key, fix.kind])).toEqual([
      ["s-work:error", "open-server"],
      ["s-work:needs-sign-in", "reconnect"],
    ]);

    expect(buildMcpWarningLine([warn("missing-grant"), warn("error", "s-gone")], VIEWS)).toEqual({
      tone: "quiet",
      fixes: [],
    });
    expect(buildMcpWarningLine([], VIEWS)).toEqual({ tone: "quiet", fixes: [] });
  });
});

describe("decideStatusBand", () => {
  const decideBandWithOverrides = (overrides: Parameters<typeof buildServer>[3]) =>
    decideStatusBand(buildViews([buildServer("s-work", "sentry", "c-work", overrides)])[0]!);

  it("decides status bands for ready, checking, off, needs-sign-in (Connection/URL/OAuth), unreachable, error, and missing Connection", () => {
    expect(decideBandWithOverrides({})).toBeNull();
    expect(decideBandWithOverrides({ status: "checking" })).toEqual({
      tone: "quiet",
      heading: null,
      text: "Checking: asking the server for its tools.",
      detail: null,
      action: null,
    });
    expect(decideBandWithOverrides({ enabled: false, status: "needs-sign-in" })).toMatchObject({
      tone: "quiet",
      heading: "Off.",
      text: "No thread gets this server. Its name, its sign-in and the projects that name it are kept.",
      action: null,
    });
    expect(
      decideBandWithOverrides({ status: "needs-sign-in", statusDetail: "revoked 09:12" }),
    ).toMatchObject({
      tone: "fail",
      detail: "revoked 09:12",
      action: { kind: "reconnect", connectionId: "c-work", label: "Reconnect Sentry · work" },
    });

    expect(decideStatusBand(URL_VIEWS[0]!)).toEqual({
      tone: "fail",
      heading: "Needs sign-in.",
      text: "Paste a new token, and this server comes back with it.",
      detail: "The server refused the token.",
      action: { kind: "sign-in", mcpServerId: "s-docs", label: "Sign in…" },
    });

    const [oauthView] = buildViews([
      buildServer("s-docs", "docs", "", {
        source: {
          kind: "url",
          url: "https://docs.example.com/mcp",
          signIn: "none",
          signInOffered: "oauth",
        },
        status: "needs-sign-in",
      }),
    ]);
    expect(decideStatusBand(oauthView!)).toMatchObject({
      text: "Sign in through your browser, or paste a token, and this server comes back with it.",
      action: { kind: "sign-in", mcpServerId: "s-docs", label: "Sign in…" },
    });

    expect(decideBandWithOverrides({ status: "unreachable" })).toMatchObject({
      tone: "fail",
      text: "Hercule asks again, with a longer wait each time. A thread that starts meanwhile says the server was left out, and gets it once it is ready.",
      action: { kind: "check", label: "Check now" },
    });
    expect(
      decideBandWithOverrides({ status: "error", statusDetail: "refused the token" }),
    ).toMatchObject({
      tone: "fail",
      heading: "Error.",
      text: "The server did not return its tools. Check now asks it again.",
      detail: "refused the token",
      action: { kind: "check", label: "Check now" },
    });

    const missingConnView = buildMcpServerViews(
      [buildServer("s-work", "sentry", "c-work", { status: "needs-sign-in" })],
      [],
      [],
    )[0]!;
    expect(decideStatusBand(missingConnView)).toBeNull();
  });
});
