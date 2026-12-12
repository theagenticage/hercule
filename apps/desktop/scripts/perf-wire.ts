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
 * - it asks for `gzip, deflate` only, as Chromium does over plain http to
 *   another host; the controller then answers in gzip, as it answers the Mac;
 * - it counts every byte each socket carries in each direction: HTTP request
 *   and answer heads, compressed bodies, and the live WebSocket's frames.
 *
 * The measured workload is fixed (`playWorkload`), about 45 s of what a busy
 * desktop sees:
 *
 * - the open thread runs a turn of 25 seconds that streams, reports Token
 *   Usage every second and runs a command every five; ten seconds in, the user
 *   sends a second message, which the controller queues and delivers when the
 *   turn ends, and which opens a second, short turn;
 * - three other threads run the same kind of turn at the same time;
 * - a new thread is spawned, one idle thread is marked Done and reopened.
 *
 * At the end it checks what the page last read: the open thread's record
 * carries its final Token Usage, its queued message showed while it was queued
 * and was gone once delivered, and the sidebar's list shows every thread in
 * the status the controller holds.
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
import { gunzipSync, inflateSync } from "node:zlib";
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

/** Rewrites a header list as the proxy forwards it: the page's origin becomes `app://hercule`, and only gzip is offered. */
const rewriteRequestHeaders = (raw: readonly string[]): string[] => {
  const out: string[] = [];
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase();
    if (name === "accept-encoding") continue;
    out.push(raw[index]!, name === "origin" ? "app://hercule" : raw[index + 1]!);
  }
  out.push("Accept-Encoding", "gzip, deflate");
  return out;
};

/** Decodes an answer's body for the checks, whatever encoding the controller chose. */
const decodeBody = (body: Buffer, encoding: string | undefined): string =>
  (encoding === "gzip"
    ? gunzipSync(body)
    : encoding === "deflate"
      ? inflateSync(body)
      : body
  ).toString("utf8");

interface Proxy {
  readonly url: string;
  readonly reset: () => void;
  readonly read: () => { sockets: Bytes; http: Record<string, OperationTraffic> };
  /** The decoded body of the last answer to a GET whose URL (path under `/api/v1`, and query) `matches`, or undefined. */
  readonly lastBody: (matches: (url: URL) => boolean) => string | undefined;
  readonly close: () => Promise<void>;
}

/**
 * Starts the counting proxy in front of `controllerUrl`, for a page served
 * from `pageOrigin`.
 */
async function startProxy(controllerUrl: string, pageOrigin: string): Promise<Proxy> {
  const target = new URL(controllerUrl);
  const sockets = new Set<Socket>();
  /** What each live socket had carried when the counters were last reset. */
  const counted = new Map<Socket, Bytes>();
  let closedBytes: Bytes = { up: 0, down: 0 };
  let http: Record<string, OperationTraffic> = {};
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
          if (request.method === "GET" && answer.statusCode === 200) {
            const encoding = answer.headers["content-encoding"];
            // Deleted first, so the map's order stays the order of the answers.
            const url = (request.url ?? "/").replace(/^\/api\/v1/, "");
            lastBodies.delete(url);
            lastBodies.set(
              url,
              decodeBody(
                Buffer.concat(chunks),
                typeof encoding === "string" ? encoding : undefined,
              ),
            );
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
      return { sockets, http: structuredClone(http) };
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

/** Classifies the live WebSocket's message payloads by kind, from the subscriptions the frames open. */
function watchWebSocket(page: Page): { reset: () => void; read: () => Record<string, Bytes> } {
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
        for (const message of [JSON.parse(text)].flat() as {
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

/** One turn's steps: `seconds` of streaming with a Token Usage report each second and a command every five. */
const buildTurn = (seconds: number, end: boolean): ScriptStep[] => [
  ...Array.from({ length: seconds }, (_, second): ScriptStep[] => [
    { kind: "stream", forMs: 1_000, deltaMs: 20 },
    {
      kind: "usage",
      usage: { inputTokens: 20_000 + 1_000 * second, outputTokens: 400 * (second + 1) },
    },
    ...(second % 5 === 4 ? [{ kind: "command", command: "pnpm test", forMs: 50 } as const] : []),
  ]).flat(),
  ...(end ? [{ kind: "end", state: "completed" } as const] : []),
];

const readSession = (fixture: ThreadFixture, id: string) =>
  fixture.call<Session>("GET", `/sessions/${id}`);

const waitForStatus = (fixture: ThreadFixture, id: string, status: Session["status"]) =>
  pollUntil(async () => ((await readSession(fixture, id)).status === status ? true : undefined), {
    timeoutMs: 60_000,
    intervalMs: 100,
    timeoutMessage: `thread ${id} did not become ${status} within 60 s`,
  });

/**
 * Plays the measured workload and returns once every thread it touched is idle
 * again. `page` is watched for the queued message while it is queued.
 */
async function playWorkload(
  fixture: ThreadFixture,
  page: Page,
  openId: string,
  workerIds: readonly string[],
  idleId: string,
): Promise<{ queuedShown: boolean; queuedGone: boolean; phases: Record<string, number> }> {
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

  const workers = workerIds.map(async (id) => {
    const { played } = await fixture.playTurn(id, PROMPT, buildTurn(TURN_SECONDS, true));
    await played;
    await waitForStatus(fixture, id, "idle");
  });

  const { played: openPlayed } = await fixture.playTurn(
    openId,
    PROMPT,
    buildTurn(TURN_SECONDS, true),
  );

  mark("turns started");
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
  const spawnedPlayed = fixture.runners[0]!.playScript(spawned!.id, buildTurn(5, true));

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
  await openRunner.playScript(openId, buildTurn(3, true));
  await waitForStatus(fixture, openId, "idle");
  mark("queued message's turn ended");
  await Promise.all(workers);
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
  return { queuedShown, queuedGone, phases };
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

const formatKb = (bytes: number) => `${(bytes / 1024).toFixed(1)} kB`;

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

    const page$ = await startPageServer(values.renderer);
    const proxy = await startProxy(fixture.url, page$.url);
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
      const ws = watchWebSocket(page);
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
      const { queuedShown, queuedGone, phases } = await playWorkload(
        fixture,
        page,
        openId,
        workerIds,
        idleThread!.id,
      );
      await waitForQuiet(proxy, 3_000);
      const windowSeconds = (Date.now() - startedAt) / 1_000;
      const { sockets, http } = proxy.read();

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
      };
      return {
        label,
        threads: threadCount,
        windowSeconds,
        sockets,
        http,
        websocket: ws.read(),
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
  for (const [check, ok] of Object.entries(reading.checks)) {
    console.log(`  ${ok ? "ok  " : "FAIL"} ${check}`);
  }
  if (Object.values(reading.checks).some((ok) => !ok)) process.exitCode = 1;
}

await main();
