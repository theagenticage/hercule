/**
 * A fake Slack for the Slack mentions and DMs tests: a workspace of people,
 * channels, direct message conversations and messages that answers the Web API methods the source calls, a Socket
 * Mode server on this machine that pushes events and records what was
 * acknowledged, and the harness a Connection's ingest handle would get from
 * the host. Every name, id and message is invented.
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
import {
  APP_TOKEN_FIELD,
  MENTIONS_USER_SCOPES,
  USER_TOKEN_FIELD,
} from "./mentions-connection-type";

export const USER_TOKEN = "xoxp-invented-user-token";
export const APP_TOKEN = "xapp-invented-app-token";

/** Ada is the user who connected. */
export const ADA = { id: "U0ADA", name: "Ada" };
export const MARTA = { id: "U0MARTA", name: "Marta Kovacs" };
export const JUN = { id: "U0JUN", name: "Jun Park" };

export const TEAM = "T0ACME";

/** The public channel #launch, and the private channel #incident-42. */
export const LAUNCH = { id: "C0LAUNCH", name: "launch" };
export const INCIDENT = { id: "G0INCIDENT", name: "incident-42" };

/** Ada's one-to-one direct messages with Marta and with Jun, a group one with both, and Marta's with Jun. */
export const DM_MARTA = { id: "D0MARTA" };
export const DM_JUN = { id: "D0JUN" };
export const GROUP_DM = { id: "G0MPDM" };
export const DM_MARTA_JUN = { id: "D0MARTAJUN" };

/** The `channel_type` Slack gives an event in each conversation of the fake workspace. */
const CHANNEL_TYPES = new Map([
  [LAUNCH.id, "channel"],
  [INCIDENT.id, "group"],
  [DM_MARTA.id, "im"],
  [DM_JUN.id, "im"],
  [DM_MARTA_JUN.id, "im"],
  [GROUP_DM.id, "mpim"],
]);

export const CONNECTION: IngestConnection = {
  id: "conn-slack-mentions",
  config: {},
  accountId: `${TEAM}:${ADA.id}`,
  displayName: "Acme · Ada",
};

/** A message as the fake workspace holds it. */
export interface FakeMessage {
  readonly channel: string;
  readonly ts: string;
  readonly user: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly subtype?: string;
  readonly botId?: string;
}

/** What one request to the fake asked. */
export interface FakeCall {
  readonly method: string;
  readonly args: URLSearchParams;
  readonly authorization: string | undefined;
}

/** A Socket Mode server on this machine, which pushes what a test asks it to. */
export interface FakeSocketServer {
  readonly address: string;
  /** The connections opened so far. */
  readonly opened: () => number;
  /** Whether a connection is open now. */
  readonly isOpen: () => boolean;
  /** The envelope ids acknowledged so far. */
  readonly acknowledged: Array<string>;
  /** Resolves once `condition` holds, checked whenever a connection opens or closes or a frame arrives. */
  readonly until: (condition: () => boolean) => Promise<void>;
  /** Pushes an Events API payload on the open connection and returns its envelope id. */
  readonly push: (payload: unknown) => string;
  /**
   * Withholds the `hello` of the next connection until `release` is called,
   * so a test can move the clock while the socket is not yet connected.
   * `opened` resolves once that connection is open.
   */
  readonly holdHello: () => { readonly opened: Promise<void>; readonly release: () => void };
  /** Tells the open connection to move, as Slack does before it refreshes one. */
  readonly sayDisconnect: () => void;
  /** Drops the open connection without a word. */
  readonly drop: () => void;
  readonly stop: () => void;
}

export interface FakeSlack {
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
  readonly calls: Array<FakeCall>;
  readonly messages: Array<FakeMessage>;
  readonly socket: FakeSocketServer;
  /** The scopes `auth.test` names in its `x-oauth-scopes` header, or undefined for no header. */
  scopes: ReadonlyArray<string> | undefined;
  /** When set, every call of this method answers this instead. */
  readonly failures: Map<
    string,
    { readonly status: number; readonly body?: unknown; readonly headers?: Record<string, string> }
  >;
}

const PEOPLE = new Map([ADA, MARTA, JUN].map((person) => [person.id, person.name]));
const CHANNELS = new Map([LAUNCH, INCIDENT].map((channel) => [channel.id, channel.name]));

/** Starts the Socket Mode server. Each connection is greeted with `hello`, as Slack does. */
const startSocketServer = (): FakeSocketServer => {
  let open: Bun.ServerWebSocket | undefined;
  let opened = 0;
  let envelopes = 0;
  const acknowledged: Array<string> = [];
  let helloHold: { readonly opened: () => void; readonly released: Promise<void> } | undefined;
  let waiting: Array<{ readonly condition: () => boolean; readonly resolve: () => void }> = [];
  const check = (): void => {
    const met = waiting.filter((wait) => wait.condition());
    waiting = waiting.filter((wait) => !met.includes(wait));
    for (const wait of met) wait.resolve();
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, bun) =>
      bun.upgrade(request) ? undefined : new Response("not a socket", { status: 400 }),
    websocket: {
      open: (ws) => {
        open = ws;
        opened += 1;
        const hold = helloHold;
        helloHold = undefined;
        const hello = () => ws.send(JSON.stringify({ type: "hello", num_connections: 1 }));
        if (hold === undefined) hello();
        else {
          hold.opened();
          void hold.released.then(hello);
        }
        check();
      },
      message: (_ws, raw) => {
        const frame = JSON.parse(String(raw)) as { envelope_id?: string };
        if (frame.envelope_id !== undefined) acknowledged.push(frame.envelope_id);
        check();
      },
      close: (ws) => {
        if (open === ws) open = undefined;
        check();
      },
    },
  });
  const requireOpen = (): Bun.ServerWebSocket => {
    if (open === undefined) throw new Error("no Socket Mode connection is open");
    return open;
  };
  return {
    address: `ws://127.0.0.1:${String(server.port)}/link`,
    opened: () => opened,
    isOpen: () => open !== undefined,
    acknowledged,
    until: (condition) => {
      if (condition()) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push({ condition, resolve });
      return promise;
    },
    push: (payload) => {
      envelopes += 1;
      const id = `envelope-${String(envelopes)}`;
      requireOpen().send(
        JSON.stringify({
          type: "events_api",
          envelope_id: id,
          payload,
          accepts_response_payload: false,
        }),
      );
      return id;
    },
    holdHello: () => {
      const openedSignal = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      helloHold = { opened: openedSignal.resolve, released: released.promise };
      return { opened: openedSignal.promise, release: released.resolve };
    },
    sayDisconnect: () => {
      requireOpen().send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
    },
    drop: () => {
      requireOpen().close(1011, "gone");
    },
    stop: () => {
      void server.stop(true);
    },
  };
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

/** Returns the permalink Slack gives a message: a thread reply carries its thread. */
export const buildPermalink = (message: {
  readonly channel: string;
  readonly ts: string;
  readonly threadTs?: string | undefined;
}): string =>
  `https://acme.slack.com/archives/${message.channel}/p${message.ts.replace(".", "")}` +
  (message.threadTs === undefined || message.threadTs === message.ts
    ? ""
    : `?thread_ts=${message.threadTs}&cid=${message.channel}`);

/** Returns a message as the Web API answers it. */
const toAnswer = (m: FakeMessage) => ({
  ts: m.ts,
  user: m.user,
  text: m.text,
  ...(m.subtype === undefined ? {} : { subtype: m.subtype }),
  ...(m.threadTs === undefined ? {} : { thread_ts: m.threadTs }),
  ...(m.botId === undefined ? {} : { bot_id: m.botId }),
});

/** Builds the fake workspace, holding `messages`. Stop its socket server when the test ends. */
export const buildFakeSlack = (messages: Array<FakeMessage> = []): FakeSlack => {
  const socket = startSocketServer();
  const fake: FakeSlack = {
    calls: [],
    messages,
    socket,
    scopes: MENTIONS_USER_SCOPES,
    failures: new Map(),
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
            const failure = fake.failures.get(method);
            if (failure !== undefined) {
              return answer(request, failure.status, failure.body ?? {}, failure.headers);
            }
            switch (method) {
              case "apps.connections.open":
                return answer(request, 200, { ok: true, url: socket.address });
              case "auth.test":
                return answer(
                  request,
                  200,
                  { ok: true, team: "Acme", team_id: TEAM, user: "ada", user_id: ADA.id },
                  fake.scopes === undefined ? {} : { "x-oauth-scopes": fake.scopes.join(",") },
                );
              case "users.info": {
                const name = PEOPLE.get(args.get("user") ?? "");
                return name === undefined
                  ? answer(request, 200, { ok: false, error: "user_not_found" })
                  : answer(request, 200, {
                      ok: true,
                      user: { name, profile: { display_name: name } },
                    });
              }
              case "conversations.info": {
                const name = CHANNELS.get(args.get("channel") ?? "");
                return name === undefined
                  ? answer(request, 200, { ok: false, error: "channel_not_found" })
                  : answer(request, 200, { ok: true, channel: { name } });
              }
              case "conversations.replies": {
                const thread = args.get("ts");
                const latest = Number(args.get("latest"));
                const found = fake.messages
                  .filter(
                    (m) =>
                      m.channel === args.get("channel") &&
                      (m.ts === thread || m.threadTs === thread) &&
                      Number(m.ts) <= latest,
                  )
                  .sort((a, b) => Number(a.ts) - Number(b.ts))
                  .map(toAnswer);
                // The oldest first, one page of `limit`.
                const limit = Number(args.get("limit"));
                return answer(request, 200, {
                  ok: true,
                  messages: found.slice(0, limit),
                  has_more: found.length > limit,
                });
              }
              case "conversations.history": {
                // Newest first, without the replies that stayed in their thread.
                const found = fake.messages
                  .filter(
                    (m) =>
                      m.channel === args.get("channel") &&
                      (m.threadTs === undefined ||
                        m.threadTs === m.ts ||
                        m.subtype === "thread_broadcast") &&
                      Number(m.ts) <= Number(args.get("latest")),
                  )
                  .sort((a, b) => Number(b.ts) - Number(a.ts))
                  .slice(0, Number(args.get("limit")))
                  .map(toAnswer);
                return answer(request, 200, { ok: true, messages: found });
              }
              case "chat.getPermalink": {
                const message = fake.messages.find(
                  (m) => m.channel === args.get("channel") && m.ts === args.get("message_ts"),
                );
                return message === undefined
                  ? answer(request, 200, { ok: false, error: "message_not_found" })
                  : answer(request, 200, { ok: true, permalink: buildPermalink(message) });
              }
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

/**
 * Returns the Events API payload Slack pushes for `message`, as the user
 * events of Ada's install deliver it, in the shape Slack documents. `team`,
 * `authorizedUser` and `authorizations` stand in for an event that is not
 * this Connection's; `authorizations: null` leaves the field out.
 */
export const buildMessageEvent = (
  message: FakeMessage,
  options: {
    readonly team?: string;
    readonly authorizedUser?: string;
    readonly authorizations?: ReadonlyArray<unknown> | null;
  } = {},
): unknown => ({
  token: "unused-verification-token",
  team_id: options.team ?? TEAM,
  api_app_id: "A0HERCULE",
  type: "event_callback",
  event_id: `Ev${message.ts.replace(".", "")}`,
  event_time: Math.floor(Number(message.ts)),
  ...(options.authorizations === null
    ? {}
    : {
        authorizations: options.authorizations ?? [
          {
            enterprise_id: null,
            team_id: options.team ?? TEAM,
            user_id: options.authorizedUser ?? ADA.id,
            is_bot: false,
            is_enterprise_install: false,
          },
        ],
      }),
  event: {
    type: "message",
    channel: message.channel,
    channel_type: CHANNEL_TYPES.get(message.channel) ?? "channel",
    user: message.user,
    text: message.text,
    ts: message.ts,
    ...(message.threadTs === undefined ? {} : { thread_ts: message.threadTs }),
    ...(message.subtype === undefined ? {} : { subtype: message.subtype }),
    ...(message.botId === undefined ? {} : { bot_id: message.botId }),
  },
});

/** What a Connection's ingest handle got from the host, and what it did with it. */
export interface IngestHarness {
  readonly context: IngestContext;
  readonly events: Array<EmittedEvent>;
  readonly observed: Array<EntityObservation>;
  readonly state: Map<string, Schema.Json>;
  readonly openSignals: Array<OpenSignal>;
  /**
   * Makes every later write to the state die, as the host's does once the
   * Connection is disabled, deleted or signed out.
   */
  readonly stopIngesting: () => void;
}

/** Builds the host's side of an ingest handle, which checks each event as the host does. */
export const buildIngestHarness = (
  credentials: Readonly<Record<string, string>> = {
    [USER_TOKEN_FIELD]: USER_TOKEN,
    [APP_TOKEN_FIELD]: APP_TOKEN,
  },
): IngestHarness => {
  const events: Array<EmittedEvent> = [];
  const observed: Array<EntityObservation> = [];
  const state = new Map<string, Schema.Json>();
  const openSignals: Array<OpenSignal> = [];
  let ingesting = true;
  const write = (change: () => void) =>
    Effect.suspend(() =>
      ingesting ? Effect.sync(change) : Effect.die(new Error("the Connection is not ingesting")),
    );
  const store: KeyValueStore = {
    get: (key) => Effect.sync(() => Option.fromUndefinedOr(state.get(key))),
    set: (key, value) => write(() => void state.set(key, value)),
    delete: (key) => write(() => void state.delete(key)),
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
    stopIngesting: () => {
      ingesting = false;
    },
  };
};
