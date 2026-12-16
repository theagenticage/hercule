/**
 * "Slack mentions and DMs", the connection type that puts Slack messages
 * mentioning the user, and direct messages to the user, on the Inbox. Its id
 * stays `slack/mentions`, the id it had before it took direct messages, so
 * the Connections made with it keep working. It is apart from the "Slack"
 * type on purpose: that one signs in to Slack's MCP server for agents, and
 * this one receives Slack's events over Socket Mode, on a Slack app of its own.
 *
 * The app is separate because Slack's guide for the Real-time Search API,
 * which the MCP app uses, asks apps that search not to subscribe to message
 * events. And Socket Mode needs an app-level token, which only Slack's app
 * settings page can make: no OAuth flow and no configuration token gives one.
 * So the user creates the app from Hercule's manifest with one link, installs
 * it, and pastes two tokens.
 *
 * The app asks for the least that a mention and a direct message need: the
 * messages of the channels and direct message conversations the user is in
 * (Slack sends no event for "a message mentions you", only "a message was
 * posted"), the names of channels and people, and no search, no files, no
 * email and no write.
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
 * and of the one-to-one and group direct messages the user is in, and the
 * names of those channels and of people. A direct message needs no name of
 * its conversation: the Inbox calls it by who wrote.
 */
export const MENTIONS_USER_SCOPES = [
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "channels:read",
  "groups:read",
  "users:read",
];

/** The user events of the app: a message posted in each kind of conversation it reads. */
export const MENTIONS_USER_EVENTS = [
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
];

/**
 * The manifest of the app the user creates. Its events are the user's own
 * (`user_events`), so it has no bot user, and they arrive over Socket Mode,
 * so it needs no public address. A user token never expires unless token
 * rotation is on, so it is off.
 */
export const MENTIONS_APP_MANIFEST = {
  display_information: {
    name: "Hercule Inbox",
    description:
      "Puts Slack messages that mention you, and direct messages to you, on your Hercule Inbox. It reads, and never posts.",
  },
  oauth_config: { scopes: { user: MENTIONS_USER_SCOPES } },
  settings: {
    event_subscriptions: { user_events: MENTIONS_USER_EVENTS },
    socket_mode_enabled: true,
    org_deploy_enabled: false,
    token_rotation_enabled: false,
  },
};

/** The address that opens Slack's "create an app" page with the manifest filled in. */
export const CREATE_APP_URL = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(MENTIONS_APP_MANIFEST))}`;

/**
 * What the user reads before pasting the tokens: the steps in Slack, how to
 * bring an app made before direct messages up to date, and what Hercule
 * receives, keeps, for how long, and from when.
 */
const SETUP_INSTRUCTIONS = [
  "Puts Slack messages that @mention you in a channel, and direct messages to you, one-to-one or in a group, on your Inbox, with a link back to Slack. It uses a Slack app of its own, apart from the Slack Connection for agents.",
  "",
  `1. [Create the app in Slack](${CREATE_APP_URL}): pick your workspace and choose Create.`,
  "2. Under Install App, choose Install to Workspace and allow it. Copy the User OAuth Token (`xoxp-`). Only you should install this app: when someone else installs it too, Slack may send a message's event for them instead, and Hercule drops it.",
  "3. Under Basic Information > App-Level Tokens, choose Generate Token, add the scope `connections:write`, and copy the token (`xapp-`).",
  "4. Paste both here.",
  "",
  "**Made the app before direct messages came?** In the app's settings, add the user scopes `im:history` and `mpim:history` under OAuth & Permissions, and the events `message.im` and `message.mpim` under Event Subscriptions > Subscribe to events on behalf of users, and save. Then choose Reinstall to Workspace under Install App, and paste the User OAuth Token it shows.",
  "",
  "**What the app may do:** read the messages of the channels and direct messages you are in (`channels:history`, `groups:history`, `im:history`, `mpim:history`), and the names of channels and people (`channels:read`, `groups:read`, `users:read`). The app-level token only opens the connection (`connections:write`). No search, no files, no email, and it never posts.",
  "",
  "**What Hercule receives:** every message in those channels and direct messages. It keeps only the ones that mention you in a channel, the direct messages other people send you, and where and when you reply. It drops the rest at once, without storing or logging it. Messages from bots and Slackbot do not count, and files are never read.",
  "",
  "**What it keeps:** for a mention, the message, its thread's first message and up to 8 messages before it, yours included. For a direct message, the message and up to 8 that others sent just before it in the conversation, or in its thread when it is in one: only from the 24 hours before it, only after your last message there, and none of your own words. Hercule reads those earlier messages from Slack when the message arrives, so they may be from before you connected. A thread too long for Slack to give at once adds none. One conversation is one Inbox item, showing the newest message, however many people write in it. Your reply in Slack takes the item off your list; Hercule keeps where and when you wrote, never what. It keeps all this in its database with your other events and Inbox items, and does not delete it yet, even after Done or once you remove this Connection.",
  "",
  "**From when:** only messages sent after you connect raise an item; the earlier messages a direct message brings, as above, may be older. Mentions and DMs sent while Hercule is not connected to Slack, or not running, may be missed: it cannot fetch them later. Messages saved to Hercule's queue survive a restart, but the queue holds at most 500 waiting for the Inbox, and messages past that are dropped. After a gap over 30 seconds or a dropped message, the Connection says when, for 24 hours.",
].join("\n");

/**
 * Checks both tokens. The user token must be a user token Slack accepts, with
 * every scope the app asks for, and names the account: `<team id>:<user
 * id>`, the same account id as the Slack Connection for agents. A token from
 * an app made before direct messages lacks their scopes, and is refused with
 * what to add, so direct messages never go missing unnoticed. The app token
 * must open a Socket Mode connection; the address Slack answers with is
 * dropped unused.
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
    const missing =
      identity.scopes === undefined
        ? []
        : MENTIONS_USER_SCOPES.filter((scope) => !identity.scopes?.includes(scope));
    if (missing.length > 0) {
      return yield* failValidation(
        `The User OAuth Token lacks the scopes ${missing.join(", ")}. Add them to the app as the steps above say, reinstall it, and paste the token it shows.`,
      );
    }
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
  displayName: "Slack mentions and DMs",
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
