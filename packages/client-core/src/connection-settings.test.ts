import { describe, expect, it } from "vitest";
import type { Connection } from "@hercule/contract";
import {
  buildFeedIntervalsDraft,
  buildFeedIntervalsPayload,
  buildRedirectUriToRegister,
  buildTopicsUpdate,
  decideFieldChoices,
  describeConnectionHealth,
  describeConnectionTypeName,
  describeFeedInterval,
  describeFeedName,
  FEED_INTERVAL_UNREADABLE,
  findOAuthConnection,
  listFlowSwitches,
  readConnectionIssues,
  summarizeConnections,
  summarizeConnectionType,
} from "./connection-settings";
import type { ConnectionFeed, ConnectionType } from "./connection-types";
import { ApiError, readErrorMessage } from "./errors";

const withSetup = (setup: ConnectionType["setup"]): ConnectionType => ({
  type: "p/t",
  displayName: "T",
  pluginName: "P",
  setup,
  hasPublicClient: false,
  clientSetupFields: [],
  registeredRedirectUris: [],
  feeds: [],
});

const CONNECTION = {
  id: "0199c0ff-aaaa-7000-8000-000000000001",
  type: "p/t",
  label: "work",
  displayName: "work",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [{ name: "token", rotatedAt: "2026-10-02T08:15:00.000Z" }],
  createdAt: "2026-10-02T08:15:00.000Z",
  updatedAt: "2026-10-02T08:15:00.000Z",
} satisfies Connection;

const REPOS: ConnectionFeed = {
  name: "repos",
  defaultIntervalSeconds: 120,
  minIntervalSeconds: 60,
};
const CHECKS: ConnectionFeed = {
  name: "check_runs",
  defaultIntervalSeconds: 60,
  minIntervalSeconds: 30,
};

describe("connection health, activity summary, and type descriptions", () => {
  it("describes health states, summarizes hourly activity, and formats connection types", () => {
    expect(describeConnectionHealth({ status: "connected" })).toEqual({
      text: "healthy",
      tone: "plain",
    });
    const gap = "Hercule was not connected to Slack from 09:12 to 10:05 UTC on 12 Dec.";
    expect(describeConnectionHealth({ status: "connected", sourceWarning: gap })).toEqual({
      text: gap,
      tone: "attention",
    });
    expect(describeConnectionHealth({ status: "needs-reauth", sourceWarning: gap })).toEqual({
      text: "needs sign-in",
      tone: "plain",
    });
    expect(describeConnectionHealth({ status: "disabled" })).toEqual({
      text: "disabled",
      tone: "plain",
    });
    expect(
      describeConnectionHealth({
        status: "error",
        statusDetail: "rate limited by GitHub",
        sourceWarning: gap,
      }),
    ).toEqual({ text: "rate limited by GitHub", tone: "fail" });
    expect(describeConnectionHealth({ status: "error" }).text).toBe("error");
    expect(describeConnectionHealth({ status: "error", statusDetail: "  " }).text).toBe("error");

    const quiet = { ...CONNECTION, id: "0199c0ff-aaaa-7000-8000-000000000002" };
    const failing = {
      ...CONNECTION,
      id: "0199c0ff-aaaa-7000-8000-000000000003",
      status: "error",
    } satisfies Connection;
    const hours = (busy: Readonly<Record<number, number>>): ReadonlyArray<number> =>
      Array.from({ length: 24 }, (_, index) => busy[index] ?? 0);

    const summary = summarizeConnections([CONNECTION, quiet, failing], {
      connections: [
        { connectionId: CONNECTION.id, hourly: hours({ 0: 1, 22: 3, 23: 4 }) },
        { connectionId: failing.id, hourly: hours({ 5: 2 }) },
        // A Connection deleted since the counts were read.
        { connectionId: "0199c0ff-aaaa-7000-8000-0000000000ff", hourly: hours({ 0: 100 }) },
      ],
    });
    expect(summary.activity.get(CONNECTION.id)?.total).toBe(8);
    expect(summary.activity.get(failing.id)?.total).toBe(2);
    expect(summary.eventCount).toBe(10);
    expect(summary.activity.get(CONNECTION.id)?.barHeights).toEqual(
      hours({ 0: 25, 22: 75, 23: 100 }),
    );
    expect(summary.activity.get(quiet.id)).toEqual({
      hourly: hours({}),
      barHeights: hours({}),
      total: 0,
    });
    expect(summary.failingCount).toBe(1);

    expect(describeConnectionTypeName(CONNECTION, withSetup([]))).toBe("T");
    expect(describeConnectionTypeName(CONNECTION, undefined)).toBe("p/t");

    expect(
      summarizeConnectionType(
        withSetup([
          { kind: "device" },
          { kind: "oauth" },
          { kind: "credentials", fields: [{ name: "pat", label: "Token" }] },
        ]),
      ),
    ).toBe("P · sign in with T or paste a token");
    expect(
      summarizeConnectionType(
        withSetup([
          { kind: "device" },
          {
            kind: "credentials",
            fields: [
              { name: "token", label: "Token" },
              { name: "org", label: "Organization slug" },
            ],
          },
        ]),
      ),
    ).toBe("P · sign in with T or enter credentials");
    expect(summarizeConnectionType(withSetup([{ kind: "pairing" }]))).toBe(
      "P · pair a chat account",
    );
    expect(summarizeConnectionType({ ...withSetup([{ kind: "device" }]), pluginName: "T" })).toBe(
      "sign in with T",
    );
    expect(summarizeConnectionType({ ...withSetup([]), pluginName: "T" })).toBe("p/t");
  });

  it("lists flow switches for every combination of device, oauth, credentials, and pairing", () => {
    const token = {
      kind: "credentials",
      fields: [{ name: "pat", label: "Personal access token" }],
    } as const;

    const deviceAndToken = withSetup([{ kind: "device" }, token]);
    expect(listFlowSwitches(deviceAndToken, "device")).toEqual([
      { flow: "credentials", label: "Paste a token instead" },
    ]);
    expect(listFlowSwitches(deviceAndToken, "credentials")).toEqual([
      { flow: "device", label: "Sign in with T instead" },
    ]);
    expect(listFlowSwitches(withSetup([token, { kind: "pairing" }]), "credentials")).toEqual([]);
    expect(
      listFlowSwitches(withSetup([{ kind: "device" }, { kind: "oauth" }, token]), "credentials"),
    ).toEqual([
      { flow: "device", label: "Sign in with a code instead" },
      { flow: "oauth", label: "Sign in with T in the browser instead" },
    ]);
    expect(listFlowSwitches(withSetup([token, { kind: "oauth" }]), "credentials")).toEqual([
      { flow: "oauth", label: "Sign in with T instead" },
    ]);
    expect(
      listFlowSwitches(
        withSetup([
          { kind: "device" },
          { kind: "credentials", fields: [{ name: "key", label: "API key" }] },
        ]),
        "device",
      ),
    ).toEqual([{ flow: "credentials", label: "Enter your API key instead" }]);
    expect(
      listFlowSwitches(
        withSetup([
          { kind: "device" },
          { kind: "credentials", fields: [{ name: "password", label: "Password" }] },
        ]),
        "device",
      ),
    ).toEqual([{ flow: "credentials", label: "Enter your password instead" }]);
    expect(
      listFlowSwitches(
        withSetup([
          { kind: "oauth" },
          {
            kind: "credentials",
            fields: [
              { name: "token", label: "Bot token" },
              { name: "secret", label: "Signing secret" },
            ],
          },
        ]),
        "oauth",
      ),
    ).toEqual([{ flow: "credentials", label: "Enter credentials instead" }]);
  });
});

describe("OAuth matching, field choices, topics, and redirect URIs", () => {
  it("finds newly added or reconnected OAuth connections only when credentials change", () => {
    const added = { ...CONNECTION, id: "0199c0ff-aaaa-7000-8000-000000000002" };
    const otherType = { ...added, type: "p/other" };
    const reconnect = { type: "p/t", connectionId: CONNECTION.id };
    const later = "2026-10-02T09:00:00.000Z";
    const waiting = { ...CONNECTION, status: "needs-reauth" as const };

    expect(findOAuthConnection([CONNECTION], [CONNECTION, added], { type: "p/t" })).toBe(added);
    expect(findOAuthConnection([CONNECTION], [CONNECTION], { type: "p/t" })).toBeUndefined();
    expect(
      findOAuthConnection([CONNECTION], [CONNECTION, otherType], { type: "p/t" }),
    ).toBeUndefined();

    const rotated = { ...CONNECTION, credentials: [{ name: "token", rotatedAt: later }] };
    expect(findOAuthConnection([waiting], [rotated], reconnect)).toBe(rotated);

    const addedCred = {
      ...CONNECTION,
      credentials: [...CONNECTION.credentials, { name: "refresh", rotatedAt: later }],
    };
    expect(findOAuthConnection([waiting], [addedCred], reconnect)).toBe(addedCred);

    expect(
      findOAuthConnection(
        [CONNECTION],
        [{ ...CONNECTION, label: "renamed", updatedAt: later }],
        reconnect,
      ),
    ).toBeUndefined();
    expect(
      findOAuthConnection(
        [CONNECTION],
        [{ ...CONNECTION, config: { org: "acme" }, updatedAt: later }],
        reconnect,
      ),
    ).toBeUndefined();
    expect(
      findOAuthConnection([waiting], [{ ...CONNECTION, updatedAt: later }], reconnect),
    ).toBeUndefined();
    expect(
      findOAuthConnection(
        [waiting],
        [{ ...waiting, credentials: [{ name: "token", rotatedAt: later }] }],
        reconnect,
      ),
    ).toBeUndefined();
    expect(findOAuthConnection([waiting], [], reconnect)).toBeUndefined();
    expect(findOAuthConnection([], [CONNECTION], reconnect)).toBe(CONNECTION);
    expect(
      findOAuthConnection([], [{ ...CONNECTION, credentials: [] }], reconnect),
    ).toBeUndefined();
  });

  it("decides field choice states, updates primary topics, and builds OAuth redirect URIs", () => {
    const choices = [{ value: "acme", label: "Acme" }];
    expect(decideFieldChoices({ isError: false, error: null, data: undefined })).toEqual({
      status: "loading",
    });
    expect(decideFieldChoices({ isError: false, error: null, data: choices })).toEqual({
      status: "loaded",
      choices,
    });
    const error = new ApiError("internal", "GitHub is down");
    expect(decideFieldChoices({ isError: true, error, data: choices })).toEqual({
      status: "failed",
      message: readErrorMessage(error),
    });

    expect(buildTopicsUpdate(["Code", "Ops"], "Code")).toBeUndefined();
    expect(buildTopicsUpdate([], "")).toBeUndefined();
    expect(buildTopicsUpdate(["Code", "Ops"], "Business")).toEqual(["Business", "Ops"]);
    expect(buildTopicsUpdate([], "Code")).toEqual(["Code"]);
    expect(buildTopicsUpdate(["Code", "Ops"], "")).toEqual(["Ops"]);
    expect(buildTopicsUpdate(["Code"], "")).toEqual([]);
    expect(buildTopicsUpdate(["Code", "Ops"], " Code ")).toBeUndefined();
    expect(buildTopicsUpdate(["Code", "Ops"], "Business ")).toEqual(["Business", "Ops"]);
    expect(buildTopicsUpdate(["Code", "Ops"], "   ")).toEqual(["Ops"]);
    expect(buildTopicsUpdate([], "   ")).toBeUndefined();
    expect(buildTopicsUpdate(["Code", "Ops"], "Ops")).toEqual(["Ops"]);

    const oauthType = withSetup([{ kind: "oauth" }]);
    expect(buildRedirectUriToRegister(oauthType, "https://n.tail.ts.net")).toBe(
      "https://n.tail.ts.net/oauth/callback",
    );
    expect(buildRedirectUriToRegister(oauthType, "https://n.tail.ts.net/")).toBe(
      "https://n.tail.ts.net/oauth/callback",
    );
    expect(
      buildRedirectUriToRegister({ ...oauthType, hasPublicClient: true }, "http://127.0.0.1:4937"),
    ).toBeUndefined();
  });
});

describe("feed intervals and validation issues", () => {
  it("formats feed names and intervals, builds drafts and payloads, and rejects non-integer inputs", () => {
    expect(describeFeedName(REPOS)).toBe("Repos");
    expect(describeFeedName(CHECKS)).toBe("Check runs");
    expect(describeFeedName({ ...REPOS, name: "pull-requests" })).toBe("Pull requests");

    expect(describeFeedInterval(REPOS, "GitHub")).toBe(
      "Every 120 seconds by default. At least 60 seconds.",
    );
    expect(
      describeFeedInterval(
        { ...REPOS, defaultIntervalSeconds: 60, minIntervalSeconds: 60 },
        "GitHub",
      ),
    ).toBe("Every 60 seconds by default, the shortest GitHub allows.");

    expect(buildFeedIntervalsDraft([REPOS, CHECKS], { repos: 300 })).toEqual({
      repos: "300",
      check_runs: "",
    });
    expect(buildFeedIntervalsDraft([REPOS], { repos: 300, gone: 90 })).toEqual({ repos: "300" });

    expect(
      buildFeedIntervalsPayload([REPOS, CHECKS], { repos: " 300 ", check_runs: "  " }),
    ).toEqual({ feedIntervals: { repos: 300 } });
    expect(buildFeedIntervalsPayload([REPOS, CHECKS], { repos: "", check_runs: "" })).toEqual({
      feedIntervals: {},
    });
    expect(buildFeedIntervalsPayload([REPOS], { repos: "10" })).toEqual({
      feedIntervals: { repos: 10 },
    });
    expect(buildFeedIntervalsPayload([REPOS, CHECKS], { repos: "abc", check_runs: "90" })).toEqual({
      errors: { repos: FEED_INTERVAL_UNREADABLE },
    });

    // `Number` reads every one of these as a number or as NaN, so each would
    // otherwise save a value the user did not type or fail with a type error.
    for (const typed of ["1.5", "-5", "1e3", "0x10", "12 s", "+60"]) {
      expect(buildFeedIntervalsPayload([REPOS], { repos: typed }), typed).toEqual({
        errors: { repos: FEED_INTERVAL_UNREADABLE },
      });
    }
  });

  it("maps validation issues onto config fields, list entries, feed intervals, or rest", () => {
    const fields = [{ name: "folder" }];

    expect(readConnectionIssues(null, fields, [REPOS])).toEqual({
      config: {},
      configEntries: {},
      feedIntervals: {},
      rest: false,
    });

    const fieldAndFeed = new ApiError("validation", "refused", {
      issues: [
        { path: ["config", "folder"], message: "must not be empty" },
        { path: ["feedIntervals", "repos"], message: "Poll repos every 60 seconds or slower" },
        { path: ["feedIntervals", "repos"], message: "a second error for the same feed" },
      ],
    });
    expect(readConnectionIssues(fieldAndFeed, fields, [REPOS])).toEqual({
      config: { folder: "must not be empty" },
      configEntries: {},
      feedIntervals: { repos: "Poll repos every 60 seconds or slower" },
      rest: false,
    });

    const listEntries = new ApiError("validation", "refused", {
      issues: [
        { path: ["config", "repos", "1"], message: "Write the repository as owner/repo." },
        { path: ["config", "repos", "3"], message: "Write the repository as owner/repo." },
      ],
    });
    expect(readConnectionIssues(listEntries, [{ name: "repos" }], [REPOS])).toEqual({
      config: {},
      configEntries: {
        repos: {
          1: "Write the repository as owner/repo.",
          3: "Write the repository as owner/repo.",
        },
      },
      feedIntervals: {},
      rest: false,
    });

    const unrendered = new ApiError("validation", "refused", {
      issues: [
        { path: ["feedIntervals", "gone"], message: "no feed named gone" },
        { path: ["config", "repos"], message: "a setting, not a feed" },
      ],
    });
    expect(readConnectionIssues(unrendered, fields, [REPOS])).toEqual({
      config: {},
      configEntries: {},
      feedIntervals: {},
      rest: true,
    });

    const whole = new ApiError("validation", "refused", {
      issues: [{ path: ["feedIntervals"], message: "too many feeds" }],
    });
    expect(readConnectionIssues(whole, fields, [REPOS]).rest).toBe(true);
    expect(readConnectionIssues(new Error("offline"), fields, [REPOS]).rest).toBe(true);
  });
});
