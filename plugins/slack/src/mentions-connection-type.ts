/**
 * "Slack mentions", the connection type that puts Slack messages mentioning
 * the user on the Inbox. It is apart from the "Slack" type on purpose: that
 * one signs in to Slack's MCP server for agents, and this one receives
 * Slack's events over Socket Mode, on a Slack app of its own.
 *
 * The app is separate because Slack's guide for the Real-time Search API,
 * which the MCP app uses, asks apps that search not to subscribe to message
 * events. And Socket Mode needs an app-level token, which only Slack's app
 * settings page can make: no OAuth flow and no configuration token gives one.
 * So the user creates the app from Hercule's manifest with one link, installs
 * it, and pastes two tokens.
 *
 * The app asks for the least that a mention needs: the messages of the
 * channels the user is in (Slack sends no event for "a message mentions you",
 * only "a message was posted"), the names of channels and people, and no
 * direct messages, no search, no files and no write.
 */
import { Effect } from "effect";
import { ConnectionValidationFailed, type ConnectionTypeContribution } from "@hercule/plugin-host";
import { openSocketAddress, readIdentity, type SlackCallError } from "./web-api";

/** The qualified id of this type: the plugin's id, a slash, and the type's own word. */
export const SLACK_MENTIONS_CONNECTION_TYPE = "slack/mentions";

/** The credential field of the app's User OAuth Token. */
export const USER_TOKEN_FIELD = "userToken";

/** The credential field of the app-level token Socket Mode needs. */
export const APP_TOKEN_FIELD = "appToken";

/**
 * The user scopes of the app: the messages of the public and private channels
 * the user is in, and the names of those channels and of people.
 */
export const MENTIONS_USER_SCOPES = [
  "channels:history",
  "groups:history",
  "channels:read",
  "groups:read",
  "users:read",
];

/**
 * The manifest of the app the user creates. Its events are the user's own
 * (`user_events`), so it has no bot user, and they arrive over Socket Mode,
 * so it needs no public address. A user token never expires unless token
 * rotation is on, so it is off.
 */
export const MENTIONS_APP_MANIFEST = {
  display_information: {
    name: "Hercule mentions",
    description:
      "Puts Slack messages that mention you on your Hercule Inbox. It reads, and never posts.",
  },
  oauth_config: { scopes: { user: MENTIONS_USER_SCOPES } },
  settings: {
    event_subscriptions: { user_events: ["message.channels", "message.groups"] },
    socket_mode_enabled: true,
    org_deploy_enabled: false,
    token_rotation_enabled: false,
  },
};

/** The address that opens Slack's "create an app" page with the manifest filled in. */
export const CREATE_APP_URL = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(MENTIONS_APP_MANIFEST))}`;

/**
 * What the user reads before pasting the tokens: what Hercule receives and
 * keeps, what it does not, and the three steps in Slack.
 */
const SETUP_INSTRUCTIONS = [
  "Puts Slack messages that @mention you in a channel on your Inbox, with their thread and a link back to Slack. It uses a Slack app of its own, apart from the Slack Connection for agents.",
  "",
  `1. [Create the app in Slack](${CREATE_APP_URL}): pick your workspace and choose Create.`,
  "2. Under Install App, choose Install to Workspace and allow it. Copy the User OAuth Token (`xoxp-`).",
  "3. Under Basic Information > App-Level Tokens, choose Generate Token, add the scope `connections:write`, and copy the token (`xapp-`).",
  "4. Paste both here.",
  "",
  "**What Hercule receives:** every message in the public and private channels you are in. It keeps only those that mention you, and drops the rest at once, without storing or logging them. No direct messages, no files, and it never posts.",
  "",
  "**What it keeps:** per mention, the message, its thread's first message and up to 8 messages before it, yours included, as long as other Inbox items. Of a reply you write after a mention, only where and when, never the text, so the reply can close the mention.",
  "",
  "**From when:** only new mentions. Mentions sent while Hercule is not connected to Slack, or not running, may be missed: it cannot fetch them later. Mentions saved to Hercule's queue survive a restart, but the queue holds at most 500 waiting for the Inbox, and mentions past that are dropped. After a gap over 30 seconds or a dropped mention, the Connection says when, for 24 hours.",
].join("\n");

/**
 * Checks both tokens. The user token must be a user token Slack accepts, and
 * names the account: `<team id>:<user id>`, the same account id as the Slack
 * Connection for agents. The app token must open a Socket Mode connection;
 * the address Slack answers with is dropped unused.
 */
const validate: ConnectionTypeContribution["validate"] = (credentials) =>
  Effect.gen(function* () {
    const userToken = credentials[USER_TOKEN_FIELD]?.trim() ?? "";
    const appToken = credentials[APP_TOKEN_FIELD]?.trim() ?? "";
    if (!userToken.startsWith("xoxp-")) {
      return yield* failValidation(
        "Paste the app's User OAuth Token, from Install App. It starts with xoxp-.",
      );
    }
    if (!appToken.startsWith("xapp-")) {
      return yield* failValidation(
        "Paste the app-level token, from Basic Information > App-Level Tokens. It starts with xapp-.",
      );
    }
    const identity = yield* explainFailure(
      readIdentity(userToken),
      "Slack refused the User OAuth Token. Copy it again from Install App.",
    );
    yield* explainFailure(
      openSocketAddress(appToken),
      "Slack refused the app-level token. Check that it has the scope connections:write, and that Socket Mode is on.",
    );
    return {
      accountId: `${identity.team_id}:${identity.user_id}`,
      displayName: `${identity.team ?? identity.team_id} · ${identity.user ?? identity.user_id}`,
    };
  });

const failValidation = (message: string) =>
  Effect.fail(new ConnectionValidationFailed({ message }));

/** Turns a failed call into the message the user reads: `refused` when Slack refused the token. */
const explainFailure = <A, R>(call: Effect.Effect<A, SlackCallError, R>, refused: string) =>
  call.pipe(
    Effect.catchTags({
      AuthError: () => failValidation(refused),
      SlackRateLimited: () =>
        failValidation("Slack is limiting how often Hercule may ask. Try again in a minute."),
      PluginError: (error) => failValidation(error.message),
    }),
  );

export const mentionsConnectionType: ConnectionTypeContribution = {
  type: "mentions",
  displayName: "Slack mentions",
  setup: [
    { kind: "checklist", markdown: SETUP_INSTRUCTIONS },
    {
      kind: "credentials",
      fields: [
        { name: USER_TOKEN_FIELD, label: "User OAuth Token", secret: true },
        { name: APP_TOKEN_FIELD, label: "App-level token", secret: true },
      ],
    },
  ],
  validate,
};
