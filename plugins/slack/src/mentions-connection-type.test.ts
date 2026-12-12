/**
 * Tests the Slack mentions connection type: what `validate` makes of the two
 * tokens the user pastes, against a fake Slack, and the app its setup link
 * creates.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import {
  APP_TOKEN_FIELD,
  CREATE_APP_URL,
  mentionsConnectionType,
  USER_TOKEN_FIELD,
} from "./mentions-connection-type";
import { MAX_PENDING } from "./ingest";
import { APP_TOKEN, buildFakeSlack, USER_TOKEN, type FakeSlack } from "./testing";

let slack: FakeSlack | undefined;

afterEach(() => {
  slack?.socket.stop();
  slack = undefined;
});

/** Runs `validate` against a fresh fake Slack. */
const validate = (
  credentials: Record<string, string>,
  arrange: (fake: FakeSlack) => void = () => {},
) => {
  const fake = buildFakeSlack();
  slack = fake;
  arrange(fake);
  return Effect.runPromise(
    Effect.result(mentionsConnectionType.validate(credentials)).pipe(Effect.provide(fake.layer)),
  );
};

const listCalls = () =>
  (slack?.calls ?? []).map(({ method, authorization }) => ({ method, authorization }));

describe("validate", () => {
  it("names the account by workspace and user, after checking both tokens", async () => {
    const result = await validate({ [USER_TOKEN_FIELD]: USER_TOKEN, [APP_TOKEN_FIELD]: APP_TOKEN });

    expect(result).toEqual(
      Result.succeed({ accountId: "T0ACME:U0ADA", displayName: "Acme · ada" }),
    );
    expect(listCalls()).toEqual([
      { method: "auth.test", authorization: `Bearer ${USER_TOKEN}` },
      { method: "apps.connections.open", authorization: `Bearer ${APP_TOKEN}` },
    ]);
  });

  it("says which token is which when they are swapped, before asking Slack", async () => {
    const result = await validate({ [USER_TOKEN_FIELD]: APP_TOKEN, [APP_TOKEN_FIELD]: USER_TOKEN });

    expect(Result.isFailure(result) && result.failure.message).toBe(
      "Paste the app's User OAuth Token, from Install App. It starts with xoxp-.",
    );
    expect(listCalls()).toEqual([]);
  });

  it("says what to check when Slack refuses the app-level token", async () => {
    const result = await validate(
      { [USER_TOKEN_FIELD]: USER_TOKEN, [APP_TOKEN_FIELD]: APP_TOKEN },
      (fake) =>
        fake.failures.set("apps.connections.open", {
          status: 200,
          body: { ok: false, error: "invalid_auth" },
        }),
    );

    expect(Result.isFailure(result) && result.failure.message).toBe(
      "Slack refused the app-level token. Check that it has the scope connections:write, and that Socket Mode is on.",
    );
  });
});

describe("the app the setup link creates", () => {
  const manifest = JSON.parse(
    new URL(CREATE_APP_URL).searchParams.get("manifest_json") ?? "{}",
  ) as {
    oauth_config: { scopes: { user?: Array<string>; bot?: Array<string> } };
    settings: { event_subscriptions: { user_events: Array<string> }; socket_mode_enabled: boolean };
  };

  it("receives over Socket Mode only messages of channels, and can read nothing else", () => {
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(manifest.settings.event_subscriptions.user_events).toEqual([
      "message.channels",
      "message.groups",
    ]);
    expect(manifest.oauth_config.scopes.bot).toBeUndefined();
    for (const scope of manifest.oauth_config.scopes.user ?? []) {
      expect(scope).toMatch(/^(channels|groups|users):(history|read)$/);
    }
  });
});

describe("the setup text", () => {
  it("names the queue's real limit, so it promises no more than the ingest keeps", () => {
    const [checklist] = mentionsConnectionType.setup;
    expect(checklist?.kind === "checklist" && checklist.markdown).toContain(
      `the queue holds at most ${String(MAX_PENDING)} waiting for the Inbox`,
    );
  });
});
