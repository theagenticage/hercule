/**
 * Measures how many bytes the desktop renderer moves over the network during
 * a busy minute, and checks that what it holds at the end is still true:
 *
 *     pnpm --filter @hercule/desktop perf:wire -- --label main
 *
 * Run it after `pnpm build:binary` (the controller, `./hercule`) and the
 * renderer's build (`pnpm --filter @hercule/desktop exec vite build --config
 * vite.renderer.config.ts`, into `out/renderer`; `--renderer <folder>` points
 * at another build, such as main's, so two builds are measured by one script).
 *
 * It starts the thread fixture's controller in a scratch Hercule Home
 * (`perf-fixture.ts`) with `--threads` threads (120 by default: four busy,
 * two waiting on a Request, the rest idle) and gives one idle thread, the one
 * the page opens, a history of `HISTORY_TURNS` messages. It loads the renderer
 * in Playwright's Chromium with a stand-in for the preload's bridge, signed
 * in, and opens that thread. Between the page and the controller sits a proxy
 * that does what the packaged app's network does:
 *
 * - the page and the API are two origins, so the browser sends the CORS
 *   preflights the packaged app sends (the proxy tells the controller the
 *   page is `app://hercule`, the only origin it allows);
 * - it asks for `gzip, deflate, br`, as the packaged app's main process does
 *   for every request to the controller (`controller-encoding.ts`); the run
 *   records which coding each answer came in;
 * - it counts every byte each socket carries in each direction: HTTP request
 *   and answer heads, compressed bodies, and the live WebSocket's frames.
 *
 * The measured workload is fixed (`playWorkload`), about 45 s of what a busy
 * desktop sees. Its event volume is fixed too, so a loaded machine stretches
 * the window but sends the same events, and its text varies as an agent's
 * does, from a seeded generator (`buildTurn`), so it compresses no better
 * than real prose and tool calls:
 *
 * - the open thread runs a turn of 25 steps of a second each: a message of
 *   50 words streamed a word per delta, a Token Usage report, and every five
 *   steps a command and a file change; ten seconds in, the user
 *   sends a second message, which the controller queues and delivers when the
 *   turn ends, and which opens a second, short turn;
 * - three other threads run the same kind of turn at the same time;
 * - a new thread is spawned, one idle thread is marked Done and reopened.
 *
 * At the end it checks what the page last read: the open thread's record
 * carries its final Token Usage, its queued message showed while it was queued
 * and was gone once delivered, and the sidebar's list shows every thread in
 * the status the controller holds. While the other threads work, from two
 * seconds into their turns, it compares twice a second each one's last
 * activity at the controller with the newest the page was told, by a list it
 * read or a push it received, and fails when the page falls more than
 * `ACTIVITY_LAG_LIMIT_SECONDS` behind.
 *
 * On Linux it also records the controller process's CPU time in the window and
 * its resident memory at the end, from `/proc`.
 *
 * It writes `out/perf-wire/<label>.json` and prints the bytes by kind. The
 * transcript's own stream (`session:<id>:stream` and `:tap`) is reported on its
 * own line, because it is the open thread's content, not a list kept fresh.
 *
 * Chromium needs its system libraries: on a Linux machine without them, set
 * LD_LIBRARY_PATH as the docstring of `capture-ui.ts` says.
 */
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { connect, type Socket } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { Page } from "playwright";
import type { Project, Session } from "../../../packages/contract/src/index";
import { PASSWORD, USERNAME } from "../../../scripts/controller-process.ts";
import { callApi } from "./fleet.ts";
import { runWithThreadFixture, type ThreadFixture } from "./perf-fixture.ts";
import { pollUntil } from "./poll.ts";
import type { ScriptStep } from "./scripted-runner.ts";
import { launchCaptureBrowser } from "./ui-capture.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

/** How many messages the open thread has had before the page opens it. */
const HISTORY_TURNS = 40;

/** How long each working thread's turn lasts, in seconds. */
const TURN_SECONDS = 25;

/** How many threads work beside the open one. */
const OTHER_WORKERS = 3;

/** A message as long as a person's usual prompt to an agent, about 600 characters. */
const PROMPT =
  "Look at the failing checkout test in the payments package. It started failing after " +
  "the currency rounding change last week. Find out whether the test is wrong or the " +
  "rounding is, fix whichever it is, and add a test for amounts that round half up in " +
  "both directions. Keep the public API of the money module as it is: the web shop and " +
  "the invoicing service both import it. When you are done, run the whole payments " +
  "suite, not just the file you touched, and tell me what else you saw that looks off, " +
  "but do not change it yet. If the fix needs a migration, stop and ask me first.";

const QUEUED_TEXT = "Also check the refund path, it uses the same rounding helper.";

/** How far, in seconds, the last activity the page was told may trail the controller's before the run fails. */
const ACTIVITY_LAG_LIMIT_SECONDS = 5;

/** The bytes one kind of traffic carried, each way. */
interface Bytes {
  up: number;
  down: number;
}

/** What one operation's HTTP requests carried: a count and the bytes of heads and bodies. */
interface OperationTraffic extends Bytes {
  requests: number;
}

/** What `--label`'s run measured, as written to its JSON file. */
interface WireReading {
  readonly label: string;
  readonly threads: number;
  readonly windowSeconds: number;
  /** Every byte every socket carried, each way: the total on the wire. */
  readonly sockets: Bytes;
  /** HTTP requests by operation (method and path with ids replaced), bytes of heads and bodies. */
  readonly http: Record<string, OperationTraffic>;
  /** The WebSocket's message payloads by kind: transcript stream, pushes, and the rest. */
  readonly websocket: Record<string, Bytes>;
  /** How many HTTP answers came in each coding (`identity` for none). */
  readonly encodings: Record<string, number>;
  /** How far the last activity the page was told trailed the controller's, over the samples taken while threads worked. */
  readonly activityLagSeconds: {
    readonly samples: number;
    readonly median: number;
    readonly max: number;
  };
  /** The controller's CPU time in the window and resident memory at its end, where `/proc` has them. */
  readonly controller: { readonly cpuSeconds: number; readonly rssKiB: number } | null;
  readonly checks: Record<string, boolean>;
  /** When each step of the workload was done, in seconds from the start of the window. */
  readonly phases: Record<string, number>;
}

/** Replaces the ids in an API path, so the requests of one operation share one key. */
const buildOperationKey = (method: string, url: string): string => {
  const { pathname } = new URL(url, "http://x");
  const path = pathname
    .replace(/^\/api\/v1/, "")
    .split("/")
    .map((part) => (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(part) ? ":id" : part))
    .join("/");
  return `${method} ${path}`;
};

/** The size in bytes of an HTTP head as it travels: the start line, each header line, and the blank line. */
const measureHead = (startLine: string, rawHeaders: readonly string[]): number => {
  let bytes = Buffer.byteLength(startLine) + 2 + 2;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    bytes += Buffer.byteLength(`${rawHeaders[index]!}: ${rawHeaders[index + 1]!}\r\n`);
  }
  return bytes;
};

/** Rewrites a header list as the proxy forwards it: the page's origin becomes `app://hercule`, and the codings are the packaged app's. */
const rewriteRequestHeaders = (raw: readonly string[]): string[] => {
  const out: string[] = [];
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase();
    if (name === "accept-encoding") continue;
    out.push(raw[index]!, name === "origin" ? "app://hercule" : raw[index + 1]!);
  }
  out.push("Accept-Encoding", "gzip, deflate, br");
  return out;
};

/** Decodes an answer's body for the checks, whatever encoding the controller chose. */
const decodeBody = (body: Buffer, encoding: string | undefined): string =>
  (encoding === "br"
    ? brotliDecompressSync(body)
    : encoding === "gzip"
      ? gunzipSync(body)
      : encoding === "deflate"
        ? inflateSync(body)
        : body
  ).toString("utf8");

interface Proxy {
  readonly url: string;
  readonly reset: () => void;
  readonly read: () => {
    sockets: Bytes;
    http: Record<string, OperationTraffic>;
    encodings: Record<string, number>;
  };
  /** The decoded body of the last answer to a GET whose URL (path under `/api/v1`, and query) `matches`, or undefined. */
  readonly lastBody: (matches: (url: URL) => boolean) => string | undefined;
  readonly close: () => Promise<void>;
}

/**
 * Starts the counting proxy in front of `controllerUrl`, for a page served
 * from `pageOrigin`. `onAnswer` sees each GET's decoded body as it arrives.
 */
async function startProxy(
  controllerUrl: string,
  pageOrigin: string,
  onAnswer: (url: URL, body: string) => void,
): Promise<Proxy> {
  const target = new URL(controllerUrl);
  const sockets = new Set<Socket>();
  /** What each live socket had carried when the counters were last reset. */
  const counted = new Map<Socket, Bytes>();
  let closedBytes: Bytes = { up: 0, down: 0 };
  let http: Record<string, OperationTraffic> = {};
  let encodings: Record<string, number> = {};
  const lastBodies = new Map<string, string>();

  const track = (socket: Socket) => {
    sockets.add(socket);
    counted.set(socket, { up: 0, down: 0 });
    socket.on("close", () => {
      const from = counted.get(socket)!;
      closedBytes = {
        up: closedBytes.up + socket.bytesRead - from.up,
        down: closedBytes.down + socket.bytesWritten - from.down,
      };
      sockets.delete(socket);
      counted.delete(socket);
    });
  };

  const server: Server = createHttpServer((request, response) => {
    const key = buildOperationKey(request.method ?? "GET", request.url ?? "/");
    const entry = (http[key] ??= { requests: 0, up: 0, down: 0 });
    entry.requests += 1;
    entry.up += measureHead(
      `${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`,
      request.rawHeaders,
    );
    const upstream = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        method: request.method,
        path: request.url,
        headers: rewriteRequestHeaders(request.rawHeaders),
      },
      (answer: IncomingMessage) => {
        const headers: string[] = [];
        for (let index = 0; index < answer.rawHeaders.length; index += 2) {
          const name = answer.rawHeaders[index]!;
          const value = answer.rawHeaders[index + 1]!;
          headers.push(
            name,
            name.toLowerCase() === "access-control-allow-origin" ? pageOrigin : value,
          );
        }
        entry.down += measureHead(`HTTP/1.1 ${String(answer.statusCode)} OK`, headers);
        response.writeHead(answer.statusCode ?? 502, headers);
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => {
          entry.down += chunk.length;
          chunks.push(chunk);
          response.write(chunk);
        });
        answer.on("end", () => {
          response.end();
          const encoding = answer.headers["content-encoding"] ?? "identity";
          encodings[encoding] = (encodings[encoding] ?? 0) + 1;
          if (request.method === "GET" && answer.statusCode === 200) {
            // Deleted first, so the map's order stays the order of the answers.
            const url = (request.url ?? "/").replace(/^\/api\/v1/, "");
            const body = decodeBody(Buffer.concat(chunks), encoding);
            lastBodies.delete(url);
            lastBodies.set(url, body);
            onAnswer(new URL(url, "http://x"), body);
          }
        });
      },
    );
    request.on("data", (chunk: Buffer) => {
      entry.up += chunk.length;
    });
    request.pipe(upstream);
    upstream.on("error", () => response.destroy());
  });
  server.on("connection", track);
  server.on("upgrade", (request: IncomingMessage, client: Socket, head: Buffer) => {
    const upstream = connect(Number(target.port), target.hostname, () => {
      let lines = `${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1\r\n`;
      const raw = request.rawHeaders;
      for (let index = 0; index < raw.length; index += 2) {
        const name = raw[index]!;
        lines += `${name}: ${name.toLowerCase() === "origin" ? "app://hercule" : raw[index + 1]!}\r\n`;
      }
      upstream.write(`${lines}\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on("error", close);
    client.on("error", close);
    upstream.on("close", close);
    client.on("close", close);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no proxy address");

  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    reset: () => {
      closedBytes = { up: 0, down: 0 };
      http = {};
      encodings = {};
      for (const socket of sockets) {
        counted.set(socket, { up: socket.bytesRead, down: socket.bytesWritten });
      }
    },
    read: () => {
      const sockets: Bytes = { ...closedBytes };
      for (const [socket, from] of counted) {
        sockets.up += socket.bytesRead - from.up;
        sockets.down += socket.bytesWritten - from.down;
      }
      return { sockets, http: structuredClone(http), encodings: { ...encodings } };
    },
    lastBody: (matches) => {
      let found: string | undefined;
      for (const [url, body] of lastBodies) if (matches(new URL(url, "http://x"))) found = body;
      return found;
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** Serves the renderer's build folder, with `index.html` for any path that is not a file. */
async function startPageServer(folder: string): Promise<{ url: string; close: () => void }> {
  const server = createHttpServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://page");
    const path = pathname === "/" ? "/index.html" : pathname;
    readFile(join(folder, path)).then(
      (contents) => {
        response.setHeader(
          "Content-Type",
          CONTENT_TYPES[extname(path)] ?? "application/octet-stream",
        );
        response.end(contents);
      },
      () => {
        response.statusCode = 404;
        response.end();
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no page address");
  return { url: `http://127.0.0.1:${String(address.port)}`, close: () => server.close() };
}

/**
 * The preload's bridge, as a script that runs before the page's own: signed in
 * to `controllerUrl` with `token`, and answering every other call as the
 * fake bridge of `src/renderer/app/testing.tsx` does. `window.__openDestination`
 * stands in for main sending `destination.open`, as a notification's click does.
 */
const buildBridgeScript = (controllerUrl: string, token: string): string => `
  (() => {
    const done = () => Promise.resolve(undefined);
    const destinations = new Set();
    window.__openDestination = (destination) => { for (const listener of destinations) listener(destination); };
    window.bridge = {
      platform: "mac",
      hiddenWindowDraws: true,
      controllerUrl: { read: () => Promise.resolve(${JSON.stringify(controllerUrl)}), save: (url) => Promise.resolve({ _tag: "Saved", origin: url }) },
      token: { read: () => Promise.resolve(${JSON.stringify(token)}), write: done },
      runnerIdentity: { read: () => Promise.resolve(null) },
      firstScreen: { report: done },
      goMenu: { set: done },
      waiting: { set: done },
      urgentSignals: { set: done },
      localController: { find: () => Promise.resolve({ _tag: "NotFound", line: null }), start: () => Promise.resolve({ _tag: "NotInstalled" }) },
      logsFolder: { show: done },
      setupToken: { read: () => Promise.resolve({ _tag: "PasteNeeded" }) },
      macUser: { read: () => Promise.resolve({ username: "ada" }) },
      folder: { pick: () => Promise.resolve({ _tag: "Cancelled" }) },
      skillFolders: { pick: () => Promise.resolve({ _tag: "Cancelled" }) },
      skillArchive: { build: () => Promise.reject(new Error("no skill archive")) },
      firstRunProgress: { read: () => Promise.resolve(null), save: done },
      appearance: {
        read: () => ({ theme: "whitehaven", followSystem: false, dayTheme: "whitehaven", nightTheme: "orient-express", glassPercent: 40, reduceTransparency: false, density: "comfortable", textSize: 2, openOn: "lastScreen", reduceMotion: true, marks: true }),
        save: () => Promise.resolve({ _tag: "Saved" }),
      },
      link: { open: () => Promise.resolve({ _tag: "Opened" }) },
      signInReturn: { listen: () => Promise.resolve({ _tag: "unavailable" }), wait: () => Promise.resolve({ _tag: "cancelled" }), cancel: done },
      menu: { onCommand: () => () => undefined },
      destination: { onOpen: (listener) => { destinations.add(listener); return () => destinations.delete(listener); } },
    };
  })();
`;

/** Calls `found` with every `lastActivityAt` map (session id to time) that `value` holds. */
const findActivity = (value: unknown, found: (activity: Record<string, string>) => void): void => {
  if (value === null || typeof value !== "object") return;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "lastActivityAt" && inner !== null && typeof inner === "object") {
      found(inner as Record<string, string>);
    } else {
      findActivity(inner, found);
    }
  }
};

/**
 * Classifies the live WebSocket's message payloads by kind, from the
 * subscriptions the frames open, and hands each received push's last
 * activities to `onActivity`.
 */
function watchWebSocket(
  page: Page,
  onActivity: (activity: Record<string, string>) => void,
): { reset: () => void; read: () => Record<string, Bytes> } {
  let kinds: Record<string, Bytes> = {};
  const topicById = new Map<number, string>();
  const add = (kind: string, way: keyof Bytes, bytes: number) => {
    (kinds[kind] ??= { up: 0, down: 0 })[way] += bytes;
  };
  page.on("websocket", (socket) => {
    const read = (way: keyof Bytes) => (frame: { payload: string | Buffer }) => {
      const text = String(frame.payload);
      const bytes = Buffer.byteLength(text);
      let kind = "protocol";
      try {
        const parsed: unknown = JSON.parse(text);
        if (way === "down" && text.includes('"lastActivityAt"')) findActivity(parsed, onActivity);
        for (const message of [parsed].flat() as {
          _tag?: string;
          tag?: string;
          id?: number;
          requestId?: number;
          payload?: { topic?: string };
        }[]) {
          if (message._tag === "Request" && message.tag === "subscribe") {
            topicById.set(Number(message.id), message.payload?.topic ?? "");
          }
          const topic = topicById.get(Number(message.requestId));
          if (message._tag === "Chunk" && topic !== undefined) {
            kind = /:(stream|tap)$/.test(topic) ? "transcript stream" : `push: ${topic}`;
          }
        }
      } catch {
        // A frame that is not JSON is the protocol's own.
      }
      add(kind, way, bytes);
    };
    socket.on("framesent", read("up"));
    socket.on("framereceived", read("down"));
  });
  return {
    reset: () => {
      kinds = {};
    },
    read: () => structuredClone(kinds),
  };
}

/** Returns a generator of numbers in [0, 1) that gives the same sequence for the same `seed` (mulberry32). */
const buildRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

/** The words an agent's prose is drawn from: plain English, the code it talks about, and its paths. */
const WORDS = (
  "the a an to of in for on with that this it is was be are not but and or if then so when " +
  "which because after before while until each every some all none both only also still just " +
  "test tests suite file files function module package type value values field record list " +
  "change changes fix fixed failing passes failed error errors rounding currency amount amounts " +
  "refund invoice checkout payment total subtotal tax discount line lines order orders customer " +
  "read reads write writes call calls returns return throws catches import export default async " +
  "await promise effect schema service layer handler query cursor page limit status queued " +
  "looks seems means found see saw check checked run ran runs add added remove removed rename " +
  "keep kept move moved split merge build built compile compiled lint typecheck format review " +
  "half up down even odd cents decimal precision banker's floor ceil truncate scale multiply " +
  "divide sum compare equal greater less boundary edge case cases input output expected actual " +
  "money.ts rounding.ts checkout.test.ts invoice.ts refund.ts currency.ts payments/ shop/ api/ " +
  "roundHalfUp toMinorUnits fromMinorUnits Money.add Money.multiply formatAmount parseAmount " +
  "describe() it() expect() toBe toEqual beforeEach vi.fn mockResolvedValue Effect.gen pipe"
).split(" ");

const COMMANDS = [
  (n: number) => `pnpm test:node packages/payments/src/rounding-${String(n)}.test.ts`,
  (n: number) => `rg -n "roundHalfUp" packages/payments/src --glob '!*.snap' | head -${String(n)}`,
  (n: number) => `git diff --stat HEAD~${String(n % 7)} -- packages/payments`,
  (n: number) => `pnpm --filter @shop/payments typecheck 2>&1 | tail -${String(n)}`,
  (n: number) => `node scripts/check-amounts.mjs --currency EUR --cases ${String(n * 13)}`,
];

/** Returns `count` words of seeded prose, with sentences, numbers and the odd code span. */
const buildProse = (random: () => number, count: number): string => {
  const words: string[] = [];
  let sentence = 0;
  for (let index = 0; index < count; index += 1) {
    const roll = random();
    let word =
      roll < 0.06
        ? String(Math.floor(random() * 100_000) / 100)
        : roll < 0.1
          ? `\`${WORDS[Math.floor(random() * WORDS.length)]!}\``
          : WORDS[Math.floor(random() * WORDS.length)]!;
    if (sentence === 0) word = word.charAt(0).toUpperCase() + word.slice(1);
    sentence += 1;
    if (sentence > 6 && random() < 0.15) {
      word += random() < 0.8 ? "." : ":";
      sentence = 0;
    } else if (random() < 0.05) {
      word += ",";
    }
    words.push(word);
  }
  return `${words.join(" ")}\n\n`;
};

/**
 * One turn's steps, `seconds` of them: each a 50-word message streamed a word
 * every 20 ms and a Token Usage report, and every fifth a command and a file
 * change. Its text comes from `seed`, so every run plays the same events.
 */
const buildTurn = (seconds: number, end: boolean, seed: number): ScriptStep[] => {
  const random = buildRandom(seed);
  return [
    ...Array.from({ length: seconds }, (_, second): ScriptStep[] => [
      { kind: "message", text: buildProse(random, 50), deltaMs: 20 },
      {
        kind: "usage",
        usage: { inputTokens: 20_000 + 1_000 * second, outputTokens: 400 * (second + 1) },
      },
      ...(second % 5 === 4
        ? ([
            {
              kind: "command",
              command: COMMANDS[Math.floor(random() * COMMANDS.length)]!(
                1 + Math.floor(random() * 40),
              ),
              forMs: 50,
            },
            {
              kind: "file_change",
              path: `packages/payments/src/${WORDS[Math.floor(random() * WORDS.length)]!.replace(/\W/g, "")}-${String(second)}.ts`,
              forMs: 50,
            },
          ] as const)
        : []),
    ]).flat(),
    ...(end ? [{ kind: "end", state: "completed" } as const] : []),
  ];
};

const readSession = (fixture: ThreadFixture, id: string) =>
  fixture.call<Session>("GET", `/sessions/${id}`);

const waitForStatus = (fixture: ThreadFixture, id: string, status: Session["status"]) =>
  pollUntil(async () => ((await readSession(fixture, id)).status === status ? true : undefined), {
    timeoutMs: 60_000,
    intervalMs: 100,
    timeoutMessage: `thread ${id} did not become ${status} within 60 s`,
  });

/** The middle value of `values`, or 0 when there are none. */
const median = (values: readonly number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)]!;
};

/**
 * Plays the measured workload and returns once every thread it touched is idle
 * again. `page` is watched for the queued message while it is queued. While
 * the other threads work, from two seconds in, each one's last activity at
 * the controller is compared twice a second with `toldActivity`, the newest
 * the page was told, in milliseconds since the epoch by session id.
 */
async function playWorkload(
  fixture: ThreadFixture,
  page: Page,
  openId: string,
  workerIds: readonly string[],
  idleId: string,
  toldActivity: ReadonlyMap<string, number>,
): Promise<{
  queuedShown: boolean;
  queuedGone: boolean;
  phases: Record<string, number>;
  activityLags: number[];
}> {
  const startedAt = Date.now();
  const phases: Record<string, number> = {};
  const mark = (phase: string) => {
    phases[phase] = (Date.now() - startedAt) / 1_000;
  };
  const runnerOf = async (id: string) => {
    const { runnerId } = await readSession(fixture, id);
    return fixture.runners.find((runner) => runner.runnerId === runnerId)!;
  };
  const openRunner = await runnerOf(openId);

  const workers = workerIds.map(async (id, index) => {
    const { played } = await fixture.playTurn(
      id,
      PROMPT,
      buildTurn(TURN_SECONDS, true, 10 + index),
    );
    await played;
    await waitForStatus(fixture, id, "idle");
  });

  const { played: openPlayed } = await fixture.playTurn(
    openId,
    PROMPT,
    buildTurn(TURN_SECONDS, true, 1),
  );

  mark("turns started");
  const activityLags: number[] = [];
  let sampling = true;
  const sampler = (async () => {
    // A turn's start moves the last activity before its push can arrive, and
    // the page learns of it from the status push that follows.
    await sleep(2_000);
    while (sampling) {
      for (const id of workerIds) {
        const { status, lastActivityAt } = await readSession(fixture, id);
        if (status !== "busy") continue;
        const told = toldActivity.get(id) ?? 0;
        activityLags.push(Math.max(0, Date.parse(lastActivityAt) - told) / 1_000);
      }
      await sleep(500);
    }
  })();
  await sleep(10_000);
  await fixture.call("POST", `/sessions/${openId}/input`, { text: QUEUED_TEXT });
  mark("message queued");
  const queuedShown = await pollUntil(
    async () =>
      (await page.locator(".queued", { hasText: QUEUED_TEXT }).count()) > 0 ? true : undefined,
    { timeoutMs: 5_000, intervalMs: 100, timeoutMessage: "the queued message never showed" },
  ).then(
    () => true,
    () => false,
  );

  await sleep(3_000);
  const {
    items: [project],
  } = await fixture.call<{ readonly items: readonly Project[] }>("GET", "/projects?limit=1");
  const [spawned] = await fixture.spawnThreads(1, {
    runner: fixture.runners[0]!,
    projectId: project!.id,
  });
  mark("thread spawned");
  // A spawned thread settles busy in the turn its prompt opened.
  const spawnedPlayed = fixture.runners[0]!.playScript(spawned!.id, buildTurn(5, true, 2));

  await sleep(2_000);
  await fixture.call("POST", "/sessions/mark-done", { sessionIds: [idleId] });
  await sleep(5_000);
  await fixture.call("POST", "/sessions/reopen", { sessionIds: [idleId] });

  mark("Done and reopened");
  await openPlayed;
  mark("open thread's first turn played");
  // The queued message opens a second turn once the first one ends.
  await pollUntil(
    async () => ((await readSession(fixture, openId)).status === "busy" ? true : undefined),
    { timeoutMs: 15_000, intervalMs: 100, timeoutMessage: "the queued message opened no turn" },
  );
  await openRunner.playScript(openId, buildTurn(3, true, 3));
  await waitForStatus(fixture, openId, "idle");
  mark("queued message's turn ended");
  await Promise.all(workers);
  sampling = false;
  await sampler;
  mark("other threads idle");
  await spawnedPlayed;
  await waitForStatus(fixture, spawned!.id, "idle");

  const queuedGone = await pollUntil(
    async () =>
      (await page.locator(".queued", { hasText: QUEUED_TEXT }).count()) === 0 ? true : undefined,
    { timeoutMs: 5_000, intervalMs: 100, timeoutMessage: "the queued message stayed" },
  ).then(
    () => true,
    () => false,
  );
  mark("queue checked");
  return { queuedShown, queuedGone, phases, activityLags };
}

/** The CPU time in seconds a Linux process has used, and its resident memory in KiB, or null off Linux. */
async function readProcessUse(pid: number): Promise<{ cpuSeconds: number; rssKiB: number } | null> {
  try {
    const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8");
    // The fields after the command's closing parenthesis start at the third, the state.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const status = await readFile(`/proc/${String(pid)}/status`, "utf8");
    // Linux counts CPU time in ticks of 1/100 s.
    return {
      cpuSeconds: (Number(fields[11]) + Number(fields[12])) / 100,
      rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]),
    };
  } catch {
    return null;
  }
}

/** Waits until the proxy has seen no new byte for `quietMs`. */
async function waitForQuiet(proxy: Proxy, quietMs: number): Promise<void> {
  let last = -1;
  let since = Date.now();
  for (;;) {
    const { sockets } = proxy.read();
    const total = sockets.up + sockets.down;
    if (total !== last) {
      last = total;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) {
      return;
    }
    await sleep(100);
  }
}

const formatKb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      label: { type: "string", default: "run" },
      renderer: { type: "string", default: join(packageDir, "out/renderer") },
      threads: { type: "string", default: "120" },
    },
  });
  const label = values.label;
  const threadCount = Number(values.threads);

  const reading = await runWithThreadFixture(async (fixture): Promise<WireReading> => {
    await fixture.growTo(threadCount);
    const idle = (
      await fixture.call<{ readonly items: readonly Session[] }>(
        "GET",
        `/sessions?kind=thread&status=idle&limit=500`,
      )
    ).items;
    const [openThread, idleThread, ...rest] = idle;
    const workerIds = rest.slice(0, OTHER_WORKERS).map((session) => session.id);
    const openId = openThread!.id;
    for (let turn = 0; turn < HISTORY_TURNS; turn += 1) {
      const { played } = await fixture.playTurn(openId, `${PROMPT} (${String(turn + 1)})`, [
        { kind: "message", text: "Done: the rounding is fixed and the suite passes.", deltaMs: 0 },
        { kind: "end", state: "completed" },
      ]);
      await played;
      await waitForStatus(fixture, openId, "idle");
    }

    const toldActivity = new Map<string, number>();
    const tell = (id: string, at: string) => {
      const time = Date.parse(at);
      if (time > (toldActivity.get(id) ?? 0)) toldActivity.set(id, time);
    };
    const page$ = await startPageServer(values.renderer);
    const proxy = await startProxy(fixture.url, page$.url, (url, body) => {
      if (url.pathname !== "/sessions") return;
      for (const session of (JSON.parse(body) as { items: Session[] }).items) {
        tell(session.id, session.lastActivityAt);
      }
    });
    const { token } = await callApi<{ readonly token: string }>(
      fixture.url,
      null,
      "POST",
      "/auth/login",
      { username: USERNAME, password: PASSWORD },
    );
    const browser = await launchCaptureBrowser();
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.addInitScript(buildBridgeScript(proxy.url, token));
      const page = await context.newPage();
      const ws = watchWebSocket(page, (activity) => {
        for (const [id, at] of Object.entries(activity)) tell(id, at);
      });
      await page.goto(page$.url);
      await page.waitForSelector("aside.side", { timeout: 60_000 });
      await page.evaluate(
        `window.__openDestination(${JSON.stringify({ kind: "thread", sessionId: openId })})`,
      );
      await page
        .getByText(`${PROMPT} (${String(HISTORY_TURNS)})`)
        .first()
        .waitFor({
          timeout: 30_000,
        });
      await waitForQuiet(proxy, 3_000);

      proxy.reset();
      ws.reset();
      const startedAt = Date.now();
      const useBefore = await readProcessUse(fixture.readControllerPid());
      const { queuedShown, queuedGone, phases, activityLags } = await playWorkload(
        fixture,
        page,
        openId,
        workerIds,
        idleThread!.id,
        toldActivity,
      );
      await waitForQuiet(proxy, 3_000);
      const windowSeconds = (Date.now() - startedAt) / 1_000;
      const useAfter = await readProcessUse(fixture.readControllerPid());
      const { sockets, http, encodings } = proxy.read();
      const activityLagSeconds = {
        samples: activityLags.length,
        median: median(activityLags),
        max: Math.max(0, ...activityLags),
      };

      const finalOpen = await readSession(fixture, openId);
      const pageOpen = JSON.parse(
        proxy.lastBody((url) => url.pathname === `/sessions/${openId}`) ?? "{}",
      ) as Session;
      const controllerThreads = (
        await fixture.call<{ readonly items: readonly Session[] }>(
          "GET",
          `/sessions?kind=thread&limit=500`,
        )
      ).items;
      const listBody = proxy.lastBody(
        (url) => url.pathname === "/sessions" && url.search.includes("thread"),
      );
      const listed = new Map(
        listBody === undefined
          ? []
          : (JSON.parse(listBody) as { items: Session[] }).items.map((s) => [s.id, s.status]),
      );
      const checks = {
        "open thread's usage is current":
          JSON.stringify(pageOpen.usage) === JSON.stringify(finalOpen.usage),
        "queued message showed while queued": queuedShown,
        "queued message gone once delivered": queuedGone,
        "sidebar list holds every thread's status": controllerThreads
          .filter((session) => session.done === undefined || listed.has(session.id))
          .every((session) => listed.get(session.id) === session.status),
        "page kept up with the other threads' last activity":
          activityLagSeconds.samples > 0 && activityLagSeconds.max <= ACTIVITY_LAG_LIMIT_SECONDS,
      };
      return {
        label,
        threads: threadCount,
        windowSeconds,
        sockets,
        http,
        websocket: ws.read(),
        encodings,
        activityLagSeconds,
        controller:
          useBefore === null || useAfter === null
            ? null
            : { cpuSeconds: useAfter.cpuSeconds - useBefore.cpuSeconds, rssKiB: useAfter.rssKiB },
        checks,
        phases,
      };
    } finally {
      await browser.close();
      await proxy.close();
      page$.close();
    }
  });

  const outDir = join(packageDir, "out/perf-wire");
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `${label}.json`), `${JSON.stringify(reading, null, 2)}\n`);

  const total = reading.sockets.up + reading.sockets.down;
  console.log(
    `\n${label}: ${formatKb(total)} on the wire in ${reading.windowSeconds.toFixed(0)} s`,
  );
  console.log(`  up ${formatKb(reading.sockets.up)}, down ${formatKb(reading.sockets.down)}`);
  const operations = Object.entries(reading.http).sort(
    ([, a], [, b]) => b.up + b.down - (a.up + a.down),
  );
  for (const [key, traffic] of operations) {
    console.log(
      `  ${key.padEnd(56)} ${String(traffic.requests).padStart(4)} req ${formatKb(traffic.up + traffic.down).padStart(10)}`,
    );
  }
  for (const [kind, bytes] of Object.entries(reading.websocket)) {
    console.log(`  ws ${kind.padEnd(53)} ${formatKb(bytes.up + bytes.down).padStart(19)}`);
  }
  console.log(`  answers by coding: ${JSON.stringify(reading.encodings)}`);
  console.log(
    `  last activity lag: median ${reading.activityLagSeconds.median.toFixed(2)} s, max ${reading.activityLagSeconds.max.toFixed(2)} s over ${String(reading.activityLagSeconds.samples)} samples`,
  );
  if (reading.controller !== null) {
    console.log(
      `  controller: ${reading.controller.cpuSeconds.toFixed(2)} s CPU, ${String(reading.controller.rssKiB)} KiB resident`,
    );
  }
  for (const [check, ok] of Object.entries(reading.checks)) {
    console.log(`  ${ok ? "ok  " : "FAIL"} ${check}`);
  }
  if (Object.values(reading.checks).some((ok) => !ok)) process.exitCode = 1;
}

await main();
