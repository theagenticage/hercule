/**
 * Tests the artifact frame the compiled binary serves (spec 13, "The artifact
 * frame") in a real browser: a page an agent wrote reaches no server, sends
 * to the thread only during user activation and only when put with input,
 * draws in the app's fonts, and reports a height that follows its content.
 *
 * A test host page embeds `/artifact-frame/` the way every client does, in
 * `<iframe sandbox="allow-scripts">`, and posts the theme and the page. The
 * host is served by a receiving server on another origin, which records every
 * other request it gets: a page that leaked would reach it.
 *
 * It sits beside the desktop tests, as `web-composer.test.ts` does, because
 * it needs what they have: Playwright on Node, its headless Chromium (run
 * `pnpm exec playwright install chromium` once if it is missing) and the
 * compiled binary (run `pnpm build:binary` first).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  findCompiledBinary,
  startController,
  type Controller,
} from "../../scripts/controller-process";
import { createTemporaryHome, type TemporaryHome } from "../harness";

/** What a frame posts to its host. */
interface FrameMessage {
  readonly type: string;
  readonly height?: number;
  readonly message?: string;
  readonly text?: string;
  readonly url?: string;
}

/** What the host posts into the frame. */
interface Artifact {
  readonly html: string;
  readonly input: boolean;
  /** The theme the host posts first; the frame's own faces when it names none. */
  readonly theme?: Readonly<Record<string, string>>;
}

let home: TemporaryHome;
let controller: Controller;
let receiver: Server;
/** The receiving server's origin, which a page that leaked would reach. */
let receiving: string;
/** The paths the receiving server was asked for, apart from the host page. */
const reached: string[] = [];
let browser: Browser;

/** The host page: a frame, the theme and the page posted on `ready`, every message reported. */
const hostPage = (frameUrl: string) => `<!doctype html>
<body style="margin:0"><script>
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-scripts";
  frame.src = ${JSON.stringify(frameUrl)};
  frame.style.cssText = "display:block;width:640px;height:0;border:0";
  addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message.type === "ready") {
      frame.contentWindow.postMessage({ type: "theme", vars: { "--ink": "#222", ...artifact.theme } }, "*");
      frame.contentWindow.postMessage({ type: "render", html: artifact.html, data: null, input: artifact.input }, "*");
    }
    if (message.type === "height") frame.style.height = message.height + "px";
    void report(message);
  });
  document.body.append(frame);
</script></body>`;

beforeAll(async () => {
  home = createTemporaryHome();
  controller = await startController({ home: home.home, binary: findCompiledBinary() });
  receiver = createServer((request, response) => {
    if (request.url === "/host") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(hostPage(`${controller.url}/artifact-frame/`));
      return;
    }
    reached.push(request.url ?? "");
    response.end();
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  receiving = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  receiver?.close();
  await controller?.stop().catch(() => -1);
  home?.remove();
});

/** An artifact shown in the host page, with what its frame has posted so far. */
interface Shown {
  readonly page: Page;
  /** Resolves with the first message, posted or still to come, that `match` accepts. */
  readonly waitFor: (match: (message: FrameMessage) => boolean) => Promise<FrameMessage>;
  readonly received: FrameMessage[];
  /** Resolves once the console, from the first line on, holds a line `match` accepts. */
  readonly waitForConsole: (match: (line: string) => boolean) => Promise<void>;
}

/** Opens the host page on a page of its own, which shows `artifact`. */
async function show(artifact: Artifact): Promise<Shown> {
  reached.length = 0;
  const page = await browser.newPage();
  onTestFinished(() => page.close());
  const received: FrameMessage[] = [];
  const logged: string[] = [];
  const waiting: Array<() => void> = [];
  const wakeAll = () => {
    for (const wake of waiting.splice(0)) wake();
  };
  page.on("console", (line) => {
    logged.push(line.text());
    wakeAll();
  });
  await page.exposeFunction("report", (message: FrameMessage) => {
    received.push(message);
    wakeAll();
  });
  await page.addInitScript((value) => {
    (globalThis as typeof globalThis & { artifact: Artifact }).artifact = value;
  }, artifact);
  await page.goto(`${receiving}/host`);
  const until = async <T>(find: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      await new Promise<void>((wake) => waiting.push(wake));
    }
  };
  return {
    page,
    received,
    waitFor: (match) => until(() => received.find(match)),
    waitForConsole: async (match) => {
      await until(() => logged.find(match));
    },
  };
}

/** The families of the faces the frame has loaded, once its fonts are ready. */
async function readLoadedFaces(page: Page): Promise<Set<string>> {
  const frame = page.frames().find((candidate) => candidate.url().includes("/artifact-frame/"));
  const loaded = await frame!.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts]
      .filter((face) => face.status === "loaded")
      .map((face) => face.family);
  });
  return new Set(loaded);
}

describe("the artifact frame", () => {
  it("serves the frame and its fonts with the frame's own policy", async () => {
    const policy =
      "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src 'self'; " +
      "connect-src 'none'; form-action 'none'";
    const document = await fetch(`${controller.url}/artifact-frame/`);
    const font = await fetch(`${controller.url}/artifact-frame/fonts/onest-latin.woff2`);
    for (const [response, cache, type] of [
      [document, "no-cache", "text/html; charset=utf-8"],
      [font, "public, max-age=86400", "font/woff2"],
    ] as const) {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("cache-control")).toBe(cache);
      expect(response.headers.get("content-security-policy")).toBe(policy);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    // A font that does not exist is not answered with the web app's page.
    const missing = await fetch(`${controller.url}/artifact-frame/fonts/missing.woff2`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
  });

  it("lets a page reach no server: no fetch, image, script or form", async () => {
    const shown = await show({
      input: false,
      html: `<form method="post" action="${receiving}/form"><input name="a" value="1"></form>
<script>
  fetch("${receiving}/fetch").catch(() => {});
  new Image().src = "${receiving}/image";
  document.body.append(Object.assign(document.createElement("script"), { src: "${receiving}/script" }));
  document.forms[0].submit();
</script>`,
    });
    // Chromium reports each blocked attempt on the console, so the test knows
    // every request was refused rather than not yet made.
    for (const path of ["/fetch", "/image", "/script", "/form"]) {
      await shown.waitForConsole((line) => line.includes(`${receiving}${path}`));
    }
    expect(reached).toEqual([]);
  });

  it("draws in the app's fonts, and reports a height that follows the content", async () => {
    const shown = await show({
      input: false,
      html: `<div id="box" style="height:120px"></div>
<p>The app's face, and <code>its mono face</code>.</p>
<button style="position:absolute;top:0;right:0" onclick="box.style.height = '300px'">Grow</button>`,
    });
    const first = await shown.waitFor((message) => message.type === "height");
    await shown.page.frameLocator("iframe").getByRole("button", { name: "Grow" }).click();
    await shown.waitFor(
      (message) => message.type === "height" && message.height === first.height! + 180,
    );

    // The fonts come from the controller, so the frame's `font-src 'self'`
    // names the controller even though the frame's own origin is opaque.
    const frame = shown.page
      .frames()
      .find((candidate) => candidate.url().includes("/artifact-frame/"));
    const loaded = await frame!.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts]
        .filter((face) => face.status === "loaded")
        .map((face) => face.family);
    });
    expect(new Set(loaded)).toEqual(new Set(["Onest", "IBM Plex Mono"]));
  });

  it("draws in the faces the host's theme names", async () => {
    const shown = await show({
      input: false,
      theme: { "--font-ui": '"Inter", sans-serif', "--font-mono": '"JetBrains Mono", monospace' },
      html: `<p>The desktop's face, and <code>its mono face</code>.</p>`,
    });
    await shown.waitFor((message) => message.type === "height");
    expect(await readLoadedFaces(shown.page)).toEqual(new Set(["Inter", "JetBrains Mono"]));
  });

  it("refuses a send on load from a page put with input", async () => {
    const shown = await show({ input: true, html: `<script>hercule.send("Go with B")</script>` });
    const error = await shown.waitFor((message) => message.type === "error");
    expect(error.message).toContain("hercule.send works only from a click or key press");
    expect(shown.received.filter((message) => message.type === "send")).toEqual([]);
  });

  it("refuses a click's send from a page put without input", async () => {
    const shown = await show({
      input: false,
      html: `<button onclick="hercule.send('Go with B')">Send</button>`,
    });
    await shown.page.frameLocator("iframe").getByRole("button", { name: "Send" }).click();
    const error = await shown.waitFor((message) => message.type === "error");
    expect(error.message).toContain("this artifact was put without --input");
    expect(shown.received.filter((message) => message.type === "send")).toEqual([]);
  });

  it("sends on a real click from a page put with input", async () => {
    const shown = await show({
      input: true,
      html: `<button onclick="hercule.send('Go with B')">Send</button>`,
    });
    await shown.page.frameLocator("iframe").getByRole("button", { name: "Send" }).click();
    expect(await shown.waitFor((message) => message.type === "send")).toEqual({
      type: "send",
      text: "Go with B",
    });
  });

  it("hands a clicked link, in HTML or SVG, to the host instead of following it", async () => {
    const shown = await show({
      input: false,
      html: `<a href="${receiving}/html">HTML</a>
<svg width="200" height="60">
  <a href="${receiving}/svg"><text x="0" y="20">SVG</text></a>
  <a xlink:href="${receiving}/xlink"><text x="0" y="50">XLink</text></a>
</svg>`,
    });
    const frame = shown.page.frameLocator("iframe");
    for (const [name, path] of [
      ["HTML", "/html"],
      ["SVG", "/svg"],
      ["XLink", "/xlink"],
    ] as const) {
      await frame.getByText(name, { exact: true }).click();
      const url = `${receiving}${path}`;
      expect(await shown.waitFor((message) => message.url === url)).toEqual({ type: "open", url });
    }
    expect(reached).toEqual([]);
  });
});
