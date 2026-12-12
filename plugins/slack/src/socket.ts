/**
 * Slack's Socket Mode, as the "Slack mentions" ingest uses it: one WebSocket
 * to Slack, opened with the app-level token, over which Slack pushes the
 * app's events. Nothing listens on a public address.
 *
 * Slack expects each event to be acknowledged within 3 seconds, and sends it
 * again when it is not. So an event is acknowledged only once `accept` has
 * kept what the ingest needs of it, and never when `accept` fails: Slack then
 * sends it again.
 *
 * The connection drops now and then, and Slack also asks the app to move to
 * a new one (`disconnect`). The loop opens a new connection each time, at
 * once after a `disconnect` and with a growing wait after a failure, which
 * starts over once a connection worked, and notes in `SocketWatch` when it was down. It stops only when Slack refuses
 * the app-level token, which only the user can fix.
 *
 * The Socket Mode address is a secret, good for one connection: it is never
 * logged and never part of a message.
 */
import { Clock, Duration, Effect, Layer, Option, Ref, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Socket from "effect/socket/Socket";
import type { AuthError, PluginError } from "@hercule/plugin-host";
import { openSocketAddress } from "./web-api";

/** The first wait before trying again after a failed connection. */
const FIRST_RETRY = Duration.seconds(1);

/** The longest wait before trying again. */
const MAX_RETRY = Duration.seconds(60);

/** A connection down for longer than this, in milliseconds, is a gap the user is told about. */
export const GAP_THRESHOLD_MS = 30_000;

/** A time the socket was down, in milliseconds since the epoch. */
export interface Gap {
  readonly from: number;
  readonly to: number;
}

/** What the loop tells the ingest about the connection. */
export interface SocketWatch {
  /** Whether a connection is open and Slack said hello on it. */
  readonly connected: boolean;
  /** Since when no connection has been open, or null while one is. */
  readonly downSince: number | null;
  /**
   * Whether a connection was open before: since the loop started, or before
   * the controller stopped, by the ingest's checkpoint. Only then is the time
   * down before the next connection a gap.
   */
  readonly everConnected: boolean;
  /** The times the socket was down for longer than `GAP_THRESHOLD_MS`, not yet reported. */
  readonly gaps: ReadonlyArray<Gap>;
  /** Slack refused the app-level token, and the loop has stopped. */
  readonly refused: AuthError | null;
  /** The last failure to keep an event, not yet reported. Slack sends that event again. */
  readonly acceptFailure: PluginError | null;
}

/**
 * Returns the watch of a loop that starts at `now`. `lastLive` is the last
 * time the Connection was known to be connected before this loop, if ever:
 * the socket counts as down since then, so the time Hercule was not running
 * is a gap like any other.
 */
export const startWatch = (now: number, lastLive: number | undefined): SocketWatch => ({
  connected: false,
  downSince: lastLive ?? now,
  everConnected: lastLive !== undefined,
  gaps: [],
  refused: null,
  acceptFailure: null,
});

/** One frame Slack sends. Only the fields the loop reads. */
const Frame = Schema.Struct({
  type: Schema.String,
  envelope_id: Schema.optionalKey(Schema.String),
  payload: Schema.optionalKey(Schema.Unknown),
});

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Frame));

/** How one connection ended: Slack asked to move, or the connection failed. */
type Ending = "disconnect" | "failed";

/**
 * Serves one connection until it ends. Acknowledges every envelope that
 * `accept` kept, and every envelope of a type the app does not handle, so
 * Slack does not send it again.
 */
const serveConnection = (
  address: string,
  accept: (payload: unknown) => Effect.Effect<void, PluginError>,
  watch: Ref.Ref<SocketWatch>,
): Effect.Effect<Ending> =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* Socket.makeWebSocket(address);
      const pull = yield* Socket.readerString(socket);
      const writer = yield* socket.writer;
      for (;;) {
        for (const raw of yield* pull) {
          const frame = Option.getOrUndefined(decodeFrame(raw));
          if (frame === undefined) continue;
          if (frame.type === "hello") {
            yield* markConnected(watch);
            continue;
          }
          if (frame.type === "disconnect") return "disconnect" as const;
          if (frame.envelope_id === undefined) continue;
          if (frame.type === "events_api") {
            const kept = yield* Effect.result(accept(frame.payload));
            if (kept._tag === "Failure") {
              yield* Ref.update(watch, (now) => ({ ...now, acceptFailure: kept.failure }));
              continue;
            }
          }
          yield* writer.write(JSON.stringify({ envelope_id: frame.envelope_id }));
        }
      }
    }),
  ).pipe(
    Effect.provide(Layer.succeed(Socket.WebSocketConstructor)(openWebSocket)),
    Effect.catch(() => Effect.succeed("failed" as const)),
  );

/** How long a closed connection waits for Slack to answer the close before it is cut. */
const CLOSE_GRACE_MS = 1000;

/**
 * Opens a WebSocket whose `close` cannot hang. Bun keeps the process alive
 * for as long as a closed WebSocket waits for the peer to answer the close,
 * which over a broken network is forever, and the controller could then never
 * stop. So a connection Slack has not let go of a second after `close` is cut
 * with Bun's `terminate`.
 */
const openWebSocket = (url: string): Socket.WebSocketLike => {
  const ws = new globalThis.WebSocket(url);
  const close = ws.close.bind(ws);
  ws.close = (code?: number, reason?: string) => {
    close(code, reason);
    const terminate = (ws as { terminate?: () => void }).terminate;
    if (terminate === undefined) return;
    const timer = setTimeout(() => {
      if (ws.readyState !== globalThis.WebSocket.CLOSED) terminate.call(ws);
    }, CLOSE_GRACE_MS);
    ws.addEventListener("close", () => clearTimeout(timer), { once: true });
  };
  return ws;
};

/** Notes that a connection is open, and the gap before it when it was long. */
const markConnected = (watch: Ref.Ref<SocketWatch>) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Ref.update(watch, (state) => ({
      ...state,
      connected: true,
      downSince: null,
      everConnected: true,
      gaps:
        state.everConnected && state.downSince !== null && now - state.downSince > GAP_THRESHOLD_MS
          ? [...state.gaps, { from: state.downSince, to: now }]
          : state.gaps,
    })),
  );

/** Notes that the connection is down, from now unless it already was. */
const markDown = (watch: Ref.Ref<SocketWatch>) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Ref.update(watch, (state) => ({
      ...state,
      connected: false,
      downSince: state.downSince ?? now,
    })),
  );

/**
 * Keeps a Socket Mode connection open with `appToken`, handing each event's
 * payload to `accept`, until Slack refuses the token. Runs until interrupted.
 */
export const runSocket = (
  appToken: string,
  accept: (payload: unknown) => Effect.Effect<void, PluginError>,
  watch: Ref.Ref<SocketWatch>,
): Effect.Effect<void, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    let wait = FIRST_RETRY;
    for (;;) {
      const address = yield* Effect.result(openSocketAddress(appToken));
      if (address._tag === "Failure") {
        const failure = address.failure;
        if (failure._tag === "AuthError") {
          yield* Ref.update(watch, (state) => ({ ...state, refused: failure }));
          return;
        }
        yield* Effect.sleep(
          failure._tag === "SlackRateLimited" ? Duration.seconds(failure.retryAfterSeconds) : wait,
        );
        wait = Duration.min(Duration.times(wait, 2), MAX_RETRY);
        continue;
      }
      const ending = yield* serveConnection(address.success, accept, watch);
      const { connected } = yield* Ref.get(watch);
      yield* markDown(watch);
      // A connection Slack said hello on worked, so the waits start over.
      if (connected) wait = FIRST_RETRY;
      if (ending === "disconnect") continue;
      yield* Effect.sleep(wait);
      wait = Duration.min(Duration.times(wait, 2), MAX_RETRY);
    }
  });
