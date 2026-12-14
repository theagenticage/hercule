/**
 * Connections: one record per external account Hercule acts through.
 *
 * The type is a plugin contribution, so what a connection needs to be set up -
 * its fields, its config schema - comes from the plugin catalog rather than
 * from here. This file holds the record the core owns: which account it is,
 * its status, and which secrets it owns.
 *
 * A `type` anywhere below is `<pluginId>/<word>`, as the catalog lists it. It
 * is one opaque string: a client passes back what the catalog gave it and never
 * parses it.
 *
 * `credentials` is references only. A value goes in on create or on a rotation
 * and is never read back, by this API or any other.
 */
import { Schema } from "effect";
import { ConnectionStatus, MAX_CONTRIBUTION_NAME_LENGTH } from "@hercule/plugin-host";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import {
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { closedRecord, closedStruct } from "../closed";
import { Id, Timestamp } from "../ids";
import { page, pageParams } from "../pagination";
import { IntakeOverrides, IntakeSettings } from "./intake-settings";
import { Authenticated } from "../security";
import { SignInRedirectUri } from "../sign-in-callback";
import { atMost, bounded, SecretValue } from "../strings";
import { Label, MAX_TASK_LABELS } from "./task";

/** Re-exported from the package plugins are written against, so both use the same list. */
export { ConnectionStatus } from "@hercule/plugin-host";

/**
 * The qualified id of the shipped GitHub connection type. A repo's credential
 * is a GitHub token, so a repo can act through no other kind of account. Every
 * place that applies this rule - the controller, the CLI, the web app's
 * account pickers - imports the id from here rather than writing it again.
 */
export const GITHUB_CONNECTION_TYPE = "github/github";

/**
 * The longest name a connection can have: "work", "personal", or the account
 * name it gets when the user gives none.
 */
export const MAX_CONNECTION_LABEL_LENGTH = 128;

const ConnectionLabel = bounded(1, MAX_CONNECTION_LABEL_LENGTH);

/** The topics a connection's events file into. A connection may have none. */
const Topics = atMost(Label, MAX_TASK_LABELS);

/**
 * The browser's origin and nothing else: scheme and host, with no path and no
 * trailing slash. The redirect URI is this origin followed by the callback
 * path, and it must match what the user registered with the provider byte for
 * byte, so the shape is fixed here rather than normalised on either side.
 */
const Origin = Schema.String.check(
  Schema.isPattern(/^https?:\/\/[^/?#]+$/, {
    message: "Write the origin as a scheme and a host with no path, like https://hercule.example.",
  }),
);

/** A connection's own plugin config, validated against the type's declared schema. */
const Config = Schema.Record(Schema.String, Schema.Json);

/**
 * The longest poll interval the user may set for a feed: one day. A feed
 * polled less often than that is better turned off, and the bound keeps the
 * number far from any limit of the timer that waits it out.
 */
export const MAX_FEED_INTERVAL_SECONDS = 86_400;

/**
 * The most poll intervals one connection can hold. A connection has one per
 * feed its type's event source declares, and a source declares a handful.
 */
export const MAX_FEED_INTERVALS = 32;

/**
 * The user's own poll interval for each feed of a connection, in whole seconds,
 * keyed by the feed's name as the event source declares it. A feed missing
 * from the map is polled at its plugin's default. The controller checks each
 * name and each value against the feeds the type declares: the name must be
 * one of them, and the value must be at least that feed's shortest interval.
 */
const FeedIntervals = closedRecord(
  bounded(1, MAX_CONTRIBUTION_NAME_LENGTH),
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_FEED_INTERVAL_SECONDS })),
).check(Schema.isMaxProperties(MAX_FEED_INTERVALS));

/** The credential values the user pastes, keyed by the field names the type declared. */
const Credentials = Schema.Record(Schema.String, SecretValue);

/** One secret the connection owns. The name, and when it was last replaced. */
export const CredentialRef = Schema.Struct({
  name: Schema.String,
  rotatedAt: Schema.optionalKey(Timestamp),
});

export type CredentialRef = Schema.Schema.Type<typeof CredentialRef>;

export const Connection = Schema.Struct({
  id: Id,
  type: Schema.String,
  /**
   * The connection's name: the one the user gave at setup, or the account name
   * when they gave none. The user can change it later.
   */
  label: ConnectionLabel,
  /**
   * The account name the type's own `validate` returned. Only a new sign-in
   * changes it; renaming the connection does not.
   */
  displayName: Schema.String,
  status: ConnectionStatus,
  statusDetail: Schema.optionalKey(Schema.String),
  /**
   * One sentence the type's `validate` returned with the account, when the
   * credentials work but cost the user something, such as "This fine-grained
   * token cannot read notifications, so review requests raise no signal".
   * It stays until the next sign-in, which replaces or clears it. Absent
   * when there is nothing to warn about.
   */
  warning: Schema.optionalKey(Schema.String),
  /**
   * One sentence the Connection's event source returned from a poll about
   * what it may have missed and the user should check by hand, such as "Hercule
   * was not connected to Slack from 09:12 to 10:05 UTC, so some mentions may be
   * missing". It stays until the source replaces or clears it. Absent when the
   * source has nothing to say.
   */
  sourceWarning: Schema.optionalKey(Schema.String),
  labels: Schema.Array(Label),
  config: Config,
  /** The user's own poll interval per feed. Empty when every feed polls at its default. */
  feedIntervals: FeedIntervals,
  credentials: Schema.Array(CredentialRef),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export type Connection = Schema.Schema.Type<typeof Connection>;

/**
 * A Connection with its Intake settings: the value in effect for every kind
 * its plugin declares, from the plugin's default, the user's choice for the
 * plugin, or the user's choice for this Connection. Only `connection.read`
 * and `connection.update` return it, so a listing never works out the levels
 * for every row.
 */
export const ConnectionDetail = Schema.Struct({
  ...Connection.fields,
  intake: IntakeSettings,
});

export type ConnectionDetail = Schema.Schema.Type<typeof ConnectionDetail>;

/** What a connection listing may be sorted by. */
export const CONNECTION_SORT_FIELDS = ["createdAt", "label"] as const;

/**
 * The payload of `connection.create`. `label` defaults to the account name the
 * credentials belong to, and `labels` to no topic.
 */
export const ConnectionCreateInput = Schema.Struct({
  type: Schema.String,
  label: Schema.optionalKey(ConnectionLabel),
  labels: Schema.optionalKey(Topics),
  config: Schema.optionalKey(Config),
  credentials: Credentials,
});

export type ConnectionCreateInput = Schema.Schema.Type<typeof ConnectionCreateInput>;

/** The payload of `connection.update`: what the user chose, never the account. */
export const ConnectionUpdateInput = Schema.Struct({
  label: Schema.optionalKey(ConnectionLabel),
  labels: Schema.optionalKey(Topics),
  config: Schema.optionalKey(Config),
  /** Replaces every poll interval at once. `{}` puts every feed back on its default. */
  feedIntervals: Schema.optionalKey(FeedIntervals),
  /**
   * Replaces this Connection's Intake overrides at once. `{ eventKinds: {},
   * signalKinds: {} }` makes every kind follow the plugin's level again.
   */
  intake: Schema.optionalKey(IntakeOverrides),
});

export type ConnectionUpdateInput = Schema.Schema.Type<typeof ConnectionUpdateInput>;

/** A fresh set of values for the fields the type declares. */
export const ConnectionCredentialsInput = Schema.Struct({ credentials: Credentials });

export type ConnectionCredentialsInput = Schema.Schema.Type<typeof ConnectionCredentialsInput>;

/**
 * The most values a setup may paste for the OAuth client its type creates, and
 * the longest each may be. A type declares a handful of fields, each a token
 * or a name, and a plugin that declares more fields than this is refused at
 * registration.
 */
export const MAX_CLIENT_VALUES = 16;
export const MAX_CLIENT_VALUE_LENGTH = 4096;

/**
 * The values the user pastes once, to let the type's plugin create an OAuth
 * client for this Connection (a Slack configuration token, for one), keyed by
 * the field names the type declared. The controller never stores them.
 *
 * A key is not bounded here, because a key the type did not declare is
 * refused by the controller without quoting it (a token pasted as a key must
 * not reach an error), and a record whose key schema fails would drop the key
 * silently or quote it. The number of keys and the length of each value are
 * bounded.
 */
const ClientValues = Schema.Record(Schema.String, bounded(0, MAX_CLIENT_VALUE_LENGTH)).check(
  Schema.isMaxProperties(MAX_CLIENT_VALUES),
);

/**
 * The payload for starting a redirect flow. The provider sends the browser
 * back to a redirect URI, and the caller says which of two it wants. Exactly
 * one of them is given.
 *
 * - `origin` is the browser's origin, when the browser can reach the
 *   controller there. The controller receives the return itself, at its
 *   callback path. It cannot see the origin, and the redirect URI built from
 *   it must match what the provider has registered, so it has to come from
 *   the browser.
 * - `redirectUri` is an address on the user's own machine, for a caller that
 *   catches the return itself, or has the user paste it, and then calls
 *   `connection.finishOAuth`. It is the only way for a controller that is not
 *   on the user's machine, because a provider that accepts only loopback
 *   addresses never sends the browser to it.
 *
 * `label`, `labels` and `config` describe a new connection, and default as
 * they do on `connection.create`. A reconnect keeps the connection's own and
 * is refused when it is given any of them: `connection.update` changes them.
 *
 * `clientValues` is for a type whose plugin creates a client for each
 * Connection (`oauth.publicClient.createdAtSetup`). A new connection must give
 * exactly the fields the type declared. A reconnect may leave it out, and
 * then signs in with the client the connection already has.
 */
export const ConnectionOAuthStartInput = Schema.Struct({
  type: Schema.String,
  origin: Schema.optionalKey(Origin),
  redirectUri: Schema.optionalKey(SignInRedirectUri),
  label: Schema.optionalKey(ConnectionLabel),
  labels: Schema.optionalKey(Topics),
  config: Schema.optionalKey(Config),
  /** Set on a reconnect: the connection whose tokens this flow replaces. */
  connectionId: Schema.optionalKey(Id),
  clientValues: Schema.optionalKey(ClientValues),
}).check(
  Schema.makeFilter((input) =>
    (input.origin === undefined) === (input.redirectUri === undefined)
      ? "Give exactly one of origin (the browser reaches the controller there) and redirectUri (the return is caught on the user's machine)."
      : undefined,
  ),
);

export type ConnectionOAuthStartInput = Schema.Schema.Type<typeof ConnectionOAuthStartInput>;

/** Where to send the browser. The state and the verifier stay on the server. */
export const ConnectionOAuthStart = Schema.Struct({ authorizationUrl: Schema.String });

export type ConnectionOAuthStart = Schema.Schema.Type<typeof ConnectionOAuthStart>;

/** The longest callback query `connection.finishOAuth` takes: an address with a code and a state is a few hundred characters. */
export const MAX_CALLBACK_QUERY_LENGTH = 8192;

/**
 * The payload of `connection.finishOAuth`: what the browser was sent back
 * with. It is the whole address the browser ended on, or only its query string
 * (`code` and `state`, or `error`). The text holds the sign-in's one-time
 * code, so it is never logged or kept.
 */
export const ConnectionOAuthFinishInput = closedStruct({
  callbackQuery: bounded(1, MAX_CALLBACK_QUERY_LENGTH),
});

export type ConnectionOAuthFinishInput = Schema.Schema.Type<typeof ConnectionOAuthFinishInput>;

/**
 * The payload for starting a device flow. It names the connection to create,
 * or the one to reconnect, exactly as `ConnectionOAuthStartInput` does. A
 * device flow needs no origin: the provider never sends a browser back.
 */
export const ConnectionDeviceStartInput = Schema.Struct({
  type: Schema.String,
  label: Schema.optionalKey(ConnectionLabel),
  labels: Schema.optionalKey(Topics),
  config: Schema.optionalKey(Config),
  /** Set on a reconnect: the connection whose credentials this flow replaces. */
  connectionId: Schema.optionalKey(Id),
});

export type ConnectionDeviceStartInput = Schema.Schema.Type<typeof ConnectionDeviceStartInput>;

/** A poll interval: a whole number of seconds, greater than zero. */
const PollInterval = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * What the user needs to finish a device flow at the provider: the code to
 * enter and the page to enter it on. `setupId` names the flow when it is
 * polled. The provider's own device code stays on the controller, because
 * anyone holding it could collect the token once the user approves.
 */
export const ConnectionDeviceStart = Schema.Struct({
  setupId: Schema.String,
  userCode: Schema.String,
  verificationUri: Schema.String,
  expiresAt: Timestamp,
  /** Seconds to wait before the first poll, and between polls after it. */
  interval: PollInterval,
});

export type ConnectionDeviceStart = Schema.Schema.Type<typeof ConnectionDeviceStart>;

export const ConnectionDevicePollInput = Schema.Struct({ setupId: Schema.String });

export type ConnectionDevicePollInput = Schema.Schema.Type<typeof ConnectionDevicePollInput>;

/**
 * The state of a device flow after one poll.
 *
 * - `pending`: the user has not approved yet. Poll again after `interval`.
 * - `slow-down`: the provider asked for slower polling. `interval` is the new,
 *   longer pause.
 * - `unreachable`: the provider could not be reached this time. The flow is
 *   still open, so poll again after `interval`.
 * - `done`: the connection is written, and is returned.
 * - `expired`: the code ran out, or the flow is unknown or already finished.
 * - `denied`: the user declined at the provider.
 * - `failed`: the provider refused the flow for another reason, such as device
 *   flow being turned off on its app; or the provider approved, but the
 *   type's own check of the account failed every time it was tried.
 *
 * The last three end the flow: polling again answers `expired`.
 */
export const ConnectionDevicePoll = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["pending", "slow-down", "unreachable"]),
    interval: PollInterval,
  }),
  Schema.Struct({ status: Schema.Literal("done"), connection: Connection }),
  Schema.Struct({
    status: Schema.Literals(["expired", "denied", "failed"]),
    message: Schema.String,
  }),
]);

export type ConnectionDevicePoll = Schema.Schema.Type<typeof ConnectionDevicePoll>;

/**
 * The most choices one config field may load. A picker longer than this is
 * unusable, and the field should take a narrower list; the controller refuses
 * a plugin's longer answer.
 */
export const MAX_CONFIG_CHOICES = 1000;

/**
 * One choice for a config field that loads its choices from the external
 * account, such as a Sentry team. `value` is what the config stores; `label`
 * is what the form shows.
 *
 * This is the same shape as the `ConfigChoice` interface in plugin-host, which
 * plugins are written against. It is declared again here as a Schema because
 * plugin-host cannot import the contract: the contract imports plugin-host.
 */
export const ConfigChoice = Schema.Struct({ value: Schema.String, label: Schema.String });

export type ConfigChoice = Schema.Schema.Type<typeof ConfigChoice>;

/** The choices `connection.listChoices` loaded from the account. */
export const ConnectionChoices = Schema.Struct({ choices: Schema.Array(ConfigChoice) });

export type ConnectionChoices = Schema.Schema.Type<typeof ConnectionChoices>;

export const connection = HttpApiGroup.make("connection")
  .add(
    HttpApiEndpoint.get("query", "/connections", {
      query: Schema.Struct({
        type: Schema.optionalKey(Schema.String),
        status: Schema.optionalKey(ConnectionStatus),
        ...pageParams(CONNECTION_SORT_FIELDS).fields,
      }),
      success: page(Connection),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.get("read", "/connections/:id", {
      params: { id: Id },
      success: ConnectionDetail,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.post("create", "/connections", {
      payload: ConnectionCreateInput,
      // The request creates a new connection, so it returns `201` rather than
      // the `200` an edit returns.
      success: HttpApiSchema.status(201)(Connection),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.patch("update", "/connections/:id", {
      params: { id: Id },
      payload: ConnectionUpdateInput,
      success: ConnectionDetail,
      // `invalid_state`: the stored row has a type this build no longer
      // defines. A different build fixes that, not a different request.
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.delete("delete", "/connections/:id", {
      params: { id: Id },
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("setCredentials", "/connections/:id/credentials", {
      params: { id: Id },
      payload: ConnectionCredentialsInput,
      success: Connection,
      // `invalid_state` in two cases:
      // - as on `update`, the row has a type this build no longer defines;
      // - the credentials belong to another account than the connection's,
      //   and the message names both. A connection keeps its account for
      //   life; the caller creates a new connection for the other account.
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    // `validation`: the field does not load its choices from the account.
    // `invalid_state`: the choices cannot be loaded, or number more than
    // `MAX_CONFIG_CHOICES`; the message says why, in the plugin's words when
    // the plugin failed.
    HttpApiEndpoint.get("listChoices", "/connections/:id/choices/:field", {
      params: { id: Id, field: Schema.String },
      success: ConnectionChoices,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    // Not under `/connections`: what it starts is a setup, and a setup is not a
    // connection until the provider sends the browser back.
    HttpApiEndpoint.post("startOAuth", "/oauth/start", {
      payload: ConnectionOAuthStartInput,
      success: ConnectionOAuthStart,
      // `invalid_state`: the plugin that owns the type has no client
      // credentials. The user fixes that in Settings; a different request
      // cannot.
      error: [Unauthenticated, Forbidden, Validation, InvalidState, Internal],
    }),
    // The end of a flow that `redirectUri` started: the caller hands over what
    // the browser came back with. The query holds the one-time `code`.
    // `validation`: the text is not a redirect answer, or names no sign-in
    // this caller started and that is still open.
    // `invalid_state`: the sign-in ended without a connection (the user
    // declined, the code could not be exchanged, the account was refused, or
    // it is another account than the connection's own). The message says
    // which, and what to do.
    HttpApiEndpoint.post("finishOAuth", "/oauth/finish", {
      payload: ConnectionOAuthFinishInput,
      success: Connection,
      error: [Unauthenticated, Forbidden, Validation, InvalidState, Internal],
    }),
    // Beside the redirect flow's start, for the same reason: a device flow is
    // a setup, not a connection, until the user approves at the provider.
    HttpApiEndpoint.post("startDeviceFlow", "/oauth/device/start", {
      payload: ConnectionDeviceStartInput,
      success: ConnectionDeviceStart,
      // `invalid_state`: the provider refused to start a device flow, or could
      // not be reached. The message says which.
      error: [Unauthenticated, Forbidden, Validation, InvalidState, Internal],
    }),
    // Every way the flow can end is a status in the success body rather than
    // an error, because each is an ordinary answer the screen shows.
    HttpApiEndpoint.post("pollDeviceFlow", "/oauth/device/poll", {
      payload: ConnectionDevicePollInput,
      success: ConnectionDevicePoll,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
  )
  .middleware(Authenticated);
