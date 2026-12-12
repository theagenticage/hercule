/**
 * A fake Slack for the event source's tests: a workspace of people and
 * messages that answers the Web API methods the source calls, and the
 * harness a Connection's ingest handle would get from the host. Every name,
 * id and message is invented.
 */
import { Effect, Layer, Option, type Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import {
  checkEmittedEvent,
  PluginError,
  type EmittedEvent,
  type EntityObservation,
  type IngestConnection,
  type IngestContext,
  type KeyValueStore,
  type OpenSignal,
} from "@hercule/plugin-host";
import { SLACK_EVENT_KINDS } from "./kinds";

export const TEST_TOKEN = "slack-user-token-invented";

/** Ada is the user who connected. */
export const ADA = { id: "U0ADA", name: "Ada" };
export const MARTA = { id: "U0MARTA", name: "Marta Kovacs" };
export const JUN = { id: "U0JUN", name: "Jun Park" };

export const TEAM = "T0ACME";

export const CONNECTION: IngestConnection = {
  id: "conn-slack",
  config: {},
  accountId: `${TEAM}:${ADA.id}`,
  displayName: "Acme · Ada",
};

/** A message as the fake workspace holds it. */
export interface FakeMessage {
  readonly channel: string;
  readonly channelName?: string;
  readonly ts: string;
  readonly user: string;
  readonly text: string;
  readonly threadTs?: string;
}

/** What one request to the fake asked. */
export interface FakeCall {
  readonly method: string;
  readonly args: URLSearchParams;
  readonly authorization: string | undefined;
}

export interface FakeSlack {
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
  readonly calls: Array<FakeCall>;
  readonly messages: Array<FakeMessage>;
  /** When set, every call answers this instead. */
  fail:
    | {
        readonly status: number;
        readonly body?: unknown;
        readonly headers?: Record<string, string>;
      }
    | undefined;
}

const PEOPLE = new Map([ADA, MARTA, JUN].map((person) => [person.id, person.name]));

/** Returns the permalink Slack gives a message: a thread reply carries its thread. */
const buildPermalink = (message: FakeMessage): string =>
  `https://acme.slack.com/archives/${message.channel}/p${message.ts.replace(".", "")}` +
  (message.threadTs === undefined || message.threadTs === message.ts
    ? ""
    : `?thread_ts=${message.threadTs}&cid=${message.channel}`);

/** Returns whether a channel id is a direct message or a group direct message in the fake. */
const isDirect = (channel: string): boolean => channel.startsWith("D") || channel.startsWith("G");

/** The messages a search matches, as the fake understands its three queries. */
const matches = (message: FakeMessage, query: string, types: ReadonlyArray<string>): boolean => {
  const direct = isDirect(message.channel);
  const typeOk = direct
    ? types.includes(message.channel.startsWith("D") ? "im" : "mpim")
    : types.includes("public_channel");
  if (!typeOk) return false;
  if (query === "is:dm") return direct;
  const from = /^from:<@(\w+)>$/.exec(query);
  if (from !== null) return message.user === from[1];
  return message.text.includes(query);
};

/** Returns the messages of the same thread or conversation around `message`. */
const listNearby = (all: ReadonlyArray<FakeMessage>, message: FakeMessage) => {
  const same = all
    .filter(
      (m) =>
        m.channel === message.channel &&
        (isDirect(m.channel) || (m.threadTs ?? m.ts) === (message.threadTs ?? message.ts)),
    )
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  const at = same.indexOf(message);
  const render = (m: FakeMessage) => ({ ts: m.ts, text: m.text, user_id: m.user });
  return { before: same.slice(0, at).map(render), after: same.slice(at + 1).map(render) };
};

const answer = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
  headers = {},
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    }),
  );

/** Builds the fake workspace, holding `messages`. */
export const buildFakeSlack = (messages: Array<FakeMessage> = []): FakeSlack => {
  const fake: FakeSlack = {
    calls: [],
    messages,
    fail: undefined,
    layer: Layer.effect(
      HttpClient.HttpClient,
      Effect.sync(() =>
        HttpClient.make((request) =>
          Effect.sync(() => {
            const method = new URL(request.url).pathname.replace("/api/", "");
            const args = new URLSearchParams(
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
            );
            fake.calls.push({ method, args, authorization: request.headers["authorization"] });
            if (fake.fail !== undefined) {
              return answer(request, fake.fail.status, fake.fail.body ?? {}, fake.fail.headers);
            }
            switch (method) {
              case "assistant.search.context": {
                const after = Number(args.get("after"));
                const types = (args.get("channel_types") ?? "").split(",");
                const found = fake.messages
                  .filter((m) => Number(m.ts) > after && matches(m, args.get("query") ?? "", types))
                  .sort((a, b) => Number(a.ts) - Number(b.ts))
                  .slice(0, Number(args.get("limit")));
                return answer(request, 200, {
                  ok: true,
                  results: {
                    messages: found.map((m) => ({
                      author_user_id: m.user,
                      author_name: PEOPLE.get(m.user),
                      team_id: TEAM,
                      channel_id: m.channel,
                      ...(m.channelName === undefined ? {} : { channel_name: m.channelName }),
                      message_ts: m.ts,
                      content: m.text,
                      is_author_bot: false,
                      permalink: buildPermalink(m),
                      ...(args.get("include_context_messages") === "true"
                        ? { context_messages: listNearby(fake.messages, m) }
                        : {}),
                    })),
                  },
                });
              }
              case "users.info": {
                const name = PEOPLE.get(args.get("user") ?? "");
                return name === undefined
                  ? answer(request, 200, { ok: false, error: "user_not_found" })
                  : answer(request, 200, {
                      ok: true,
                      user: { name, profile: { display_name: name } },
                    });
              }
              case "conversations.info":
                return answer(request, 200, { ok: true, channel: { name: "design" } });
              default:
                return answer(request, 200, { ok: false, error: "unknown_method" });
            }
          }),
        ),
      ),
    ),
  };
  return fake;
};

/** What a Connection's ingest handle got from the host, and what it did with it. */
export interface IngestHarness {
  readonly context: IngestContext;
  readonly events: Array<EmittedEvent>;
  readonly observed: Array<EntityObservation>;
  readonly state: Map<string, Schema.Json>;
  readonly openSignals: Array<OpenSignal>;
}

/** Builds the host's side of an ingest handle, which checks each event as the host does. */
export const buildIngestHarness = (
  credentials: Readonly<Record<string, string>> = { accessToken: TEST_TOKEN },
): IngestHarness => {
  const events: Array<EmittedEvent> = [];
  const observed: Array<EntityObservation> = [];
  const state = new Map<string, Schema.Json>();
  const openSignals: Array<OpenSignal> = [];
  const store: KeyValueStore = {
    get: (key) => Effect.sync(() => Option.fromUndefinedOr(state.get(key))),
    set: (key, value) => Effect.sync(() => void state.set(key, value)),
    delete: (key) => Effect.sync(() => void state.delete(key)),
    list: () => Effect.sync(() => [...state.keys()]),
  };
  const seen = new Set<string>();
  return {
    context: {
      emit: (event) =>
        Effect.andThen(
          checkEmittedEvent(SLACK_EVENT_KINDS, event),
          Effect.sync(() => {
            if (seen.has(event.dedupKey)) return;
            seen.add(event.dedupKey);
            events.push(event);
          }),
        ),
      state: store,
      credentials: () => Effect.succeed({ ...credentials }),
      openSignals: () => Effect.sync(() => [...openSignals]),
      entities: {
        reconcile: () => Effect.fail(new PluginError({ message: "the source never reconciles" })),
        refresh: (list) => Effect.sync(() => void observed.push(...list)),
        listWanted: () => Effect.succeed([]),
        listTrackedBranches: () => Effect.succeed([]),
        reportMissing: () => Effect.void,
      },
    },
    events,
    observed,
    state,
    openSignals,
  };
};
