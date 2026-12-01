/**
 * The ingest handle of one GitHub Connection: what the host calls to poll
 * each of its four feeds, `notifications`, `repos`, `checks` and `entities`.
 *
 * Every poll reads the token and the watch list afresh, so a refreshed token
 * or a newly linked repository is used from the next poll on. The handle
 * keeps two things in memory between polls: the details the `entities` feed
 * reported last (`EntityDetailCache`), and what GitHub said about the
 * Connection's rate limits (`GithubRateLimiter`), which all four feeds and the
 * Connection's entity lookup share.
 */
import { Clock, Effect, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import {
  AuthError,
  PluginError,
  type EventSourceContribution,
  type IngestContext,
  type PollResult,
} from "@hercule/plugin-host";
import { readToken } from "../api";
import { DEFAULT_CHECKS_WINDOW_DAYS, GithubConnectionConfig } from "../connection-type";
import type { GithubIdentity } from "../identity";
import {
  forgetConnectionRateLimiters,
  GithubRateLimiter,
  makeGithubRateLimiter,
  readConnectionRateLimiter,
  type GithubBucket,
} from "../rate-limit";
import { readWatchList } from "../watch-list";
import { pollChecks } from "./checks";
import { makeEntityDetailCache, pollEntities, type EntityDetailCache } from "./entities";
import { pollNotifications } from "./notifications";
import { pollRepos } from "./repos";
import { convertHttpError, type GraphqlError } from "./requests";

/**
 * Reads the Connection's token. Fails with an `AuthError` when the
 * credentials hold no token, because only the user can fix that, and with a
 * `PluginError` when the host could not read the credentials at all.
 */
export const readConnectionToken = (
  context: Pick<IngestContext, "credentials">,
): Effect.Effect<string, AuthError | PluginError> =>
  Effect.gen(function* () {
    const credentials = yield* context
      .credentials()
      .pipe(Effect.mapError((error) => new PluginError({ message: error.message })));
    const token = readToken(credentials);
    if (token === undefined) {
      return yield* new AuthError({
        message: "The Connection has no GitHub token. Reconnect it to sign in to GitHub again.",
      });
    }
    return token;
  });

/** What one ingest handle keeps in memory between polls. */
export interface GithubIngestMemory {
  readonly entityDetails: EntityDetailCache;
  /** Returns the governor of the handle's Connection for the token a poll read. */
  readonly readRateLimiter: (token: string) => ReturnType<typeof makeGithubRateLimiter>;
}

/**
 * Creates the memory of a newly opened ingest handle: no details, and
 * `readRateLimiter`, or else one empty governor for every token.
 */
export const makeGithubIngestMemory = (
  readRateLimiter?: (token: string) => ReturnType<typeof makeGithubRateLimiter>,
): GithubIngestMemory => {
  const only = makeGithubRateLimiter();
  return {
    entityDetails: makeEntityDetailCache(),
    readRateLimiter: readRateLimiter ?? (() => only),
  };
};

/**
 * Polls one feed once, with the Connection's token, config and GitHub
 * account, and the memory of the handle.
 */
type FeedPoll = (
  token: string,
  config: GithubConnectionConfig,
  context: IngestContext,
  identity: GithubIdentity,
  memory: GithubIngestMemory,
) => Effect.Effect<PollResult, GraphqlError, HttpClient.HttpClient>;

/**
 * The poll of each feed, by the feed's name. The names are the feeds the
 * event source declares in `../index.ts`, and the host polls no other.
 */
const FEED_POLLS: Record<"notifications" | "repos" | "checks" | "entities", FeedPoll> = {
  notifications: (token, _config, context) => pollNotifications(token, context),
  repos: (token, config, context, identity) =>
    Effect.flatMap(readWatchList(context.resources, config.repos ?? []), (watchList) =>
      pollRepos(token, context, watchList, identity),
    ),
  checks: (token, config, context, identity) =>
    Effect.flatMap(readWatchList(context.resources, config.repos ?? []), (watchList) =>
      pollChecks(
        token,
        context,
        watchList,
        config.checksWindowDays ?? DEFAULT_CHECKS_WINDOW_DAYS,
        identity,
      ),
    ),
  entities: (token, _config, context, _identity, memory) =>
    context.entities === undefined
      ? Effect.fail(
          new PluginError({
            message:
              "The host gave the GitHub plugin no way to report entities, so the entities feed cannot run.",
          }),
        )
      : pollEntities(token, context.entities, memory.entityDetails),
};

/** The name of one of the event source's feeds, such as `repos`. */
export type GithubFeed = keyof typeof FEED_POLLS;

/**
 * The rate-limit buckets each feed spends, so a feed slows down when one of
 * them runs low. `repos` and `checks` search for the user's own pull
 * requests, and `checks` reads their checks over GraphQL.
 */
const FEED_BUCKETS: Record<GithubFeed, ReadonlyArray<GithubBucket>> = {
  notifications: ["core"],
  repos: ["core", "search"],
  checks: ["core", "search", "graphql"],
  entities: ["graphql"],
};

/**
 * The interval every feed is polled at by default, in seconds (see the event
 * source's feeds in `../index.ts`). A feed that slows down stretches this.
 */
const FEED_INTERVAL_SECONDS = 60;

/**
 * Polls one feed once and returns when the host may poll it next. A rate
 * limit is not a failure: the poll stops, and succeeds with
 * `nextAfterSeconds` set to the wait GitHub asked for, or the governor
 * (`GithubRateLimiter`) asked for before any request was sent.
 *
 * Every request of the poll goes through the governor of the Connection and
 * the token the poll read. When one of
 * the feed's buckets runs low, the poll asks the host to wait longer than
 * the feed's interval (`computePaceDelaySeconds`), so background polling
 * slows down before it has to stop.
 *
 * Fails with an `AuthError` when GitHub rejects the token, and with a
 * `PluginError` for any other failure, an error status included.
 */
export const pollGithubFeed = (
  feed: GithubFeed,
  config: GithubConnectionConfig,
  context: IngestContext,
  identity: GithubIdentity,
  memory: GithubIngestMemory,
): Effect.Effect<PollResult, AuthError | PluginError, HttpClient.HttpClient> =>
  Effect.flatMap(readConnectionToken(context), (token) => {
    const rateLimiter = memory.readRateLimiter(token);
    return convertHttpError(FEED_POLLS[feed](token, config, context, identity, memory)).pipe(
      Effect.catchTag("GithubRateLimited", (limit) =>
        Effect.succeed({ nextAfterSeconds: limit.retryAfterSeconds }),
      ),
      Effect.flatMap((result) =>
        Effect.map(Clock.currentTimeMillis, (nowMs): PollResult => {
          const pace = rateLimiter.computePaceDelaySeconds(
            FEED_BUCKETS[feed],
            FEED_INTERVAL_SECONDS,
            nowMs,
          );
          return pace === undefined
            ? result
            : { ...result, nextAfterSeconds: Math.max(result.nextAfterSeconds ?? 0, pace) };
        }),
      ),
      Effect.provideService(GithubRateLimiter, rateLimiter),
    );
  });

/**
 * Opens the ingest handle for one GitHub Connection. Fails with a
 * `PluginError` when the Connection's config does not match
 * `GithubConnectionConfig`.
 *
 * The fetch client is provided here, where the host calls in, so everything
 * below can be tested with a stub client.
 */
export const openGithubIngest: EventSourceContribution["open"] = (connection, context) =>
  Effect.map(
    Schema.decodeUnknownEffect(GithubConnectionConfig)(connection.config).pipe(
      Effect.mapError(
        (error) =>
          new PluginError({
            message: `The GitHub Connection's config is invalid: ${error.message}`,
          }),
      ),
    ),
    (config) => {
      const memory = makeGithubIngestMemory((token) =>
        readConnectionRateLimiter(connection.id, token),
      );
      return {
        // The host polls only the feeds the event source declares, which are
        // the keys of `FEED_POLLS`. The Connection's account is the user:
        // `validate` returned GitHub's numeric user id and the login.
        poll: (feed) =>
          pollGithubFeed(
            feed as GithubFeed,
            config,
            context,
            { accountId: connection.accountId, login: connection.displayName },
            memory,
          ).pipe(Effect.provide(FetchHttpClient.layer)),
        close: Effect.sync(() => forgetConnectionRateLimiters(connection.id)),
      };
    },
  );
