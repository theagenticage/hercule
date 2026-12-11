/**
 * Tests how main opens a link for the renderer (`link.open`): the outcome the
 * renderer gets, and what main logs, when the system cannot open the browser.
 * The link is one a sign-in made, with a one-time `state` in its query, which
 * must reach neither the reply nor the log. Electron's `shell` is faked. And
 * which address main lets a frame in the window load: the artifact frame's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Logger } from "effect";
import { answerIpcMessage } from "./ipc/message";
import { isArtifactFrameUrl, openInBrowser } from "./security";

const electron = vi.hoisted(() => ({
  openExternal: (() => Promise.resolve()) as (url: string) => Promise<void>,
}));

vi.mock("electron", () => ({
  shell: { openExternal: (url: string) => electron.openExternal(url) },
}));

const SIGN_IN_URL = "https://auth.docs.example/authorize?state=one-time-state&client_id=x";
const mainFrame = { origin: "app://hercule" };

/** Runs `link.open` as main answers it, and returns the reply and every line main logged. */
const answerLinkOpen = async (url: unknown) => {
  const logged: unknown[] = [];
  const logger = Logger.make<unknown, void>(({ message }) => {
    logged.push(message);
  });
  const reply = await Effect.runPromise(
    answerIpcMessage("link.open", ({ url: requested }) => openInBrowser(requested), {
      senderFrame: mainFrame,
      mainFrame,
      args: [{ url }],
    }).pipe(Effect.provide(Logger.layer([logger]))),
  );
  return { reply, logged };
};

describe("link.open", () => {
  beforeEach(() => {
    electron.openExternal = () => Promise.resolve();
  });

  it("answers Opened after handing the link to the system", async () => {
    const opened: string[] = [];
    electron.openExternal = (url) => {
      opened.push(url);
      return Promise.resolve();
    };

    const { reply, logged } = await answerLinkOpen(SIGN_IN_URL);

    expect(reply).toEqual({ response: { _tag: "Opened" } });
    expect(opened).toEqual([SIGN_IN_URL]);
    expect(logged).toEqual([]);
  });

  it("answers NotOpened with a sentence when the system cannot open the browser, and the sentence, the reply and the log never hold the link", async () => {
    electron.openExternal = (url) =>
      Promise.reject(new Error(`Failed to open ${url}: no application is set for https`));

    const { reply, logged } = await answerLinkOpen(SIGN_IN_URL);

    expect(reply).toEqual({
      response: {
        _tag: "NotOpened",
        reason: "The system could not open your default browser. Check that one is set.",
      },
    });
    expect(logged).toEqual([
      ["Could not open a link to https://auth.docs.example in the browser."],
    ]);
    const everything = JSON.stringify([reply, logged]);
    expect(everything).not.toContain("one-time-state");
    expect(everything).not.toContain("authorize");
    expect(everything).not.toContain("no application is set");
  });

  it("refuses non-web schemes and credential-bearing URLs without leaking secrets into reply or log", async () => {
    const opened: string[] = [];
    electron.openExternal = (target) => {
      opened.push(target);
      return Promise.resolve();
    };

    const nonWeb = await answerLinkOpen("nope://auth.docs.example/authorize?state=one-time-state");
    expect(JSON.stringify(nonWeb.reply)).toContain("Expected an http: or https: URL");
    expect(nonWeb.logged).toHaveLength(1);
    const nonWebAll = JSON.stringify([nonWeb.reply, nonWeb.logged]);
    expect(nonWebAll).toContain("url");
    expect(nonWebAll).not.toContain("one-time-state");
    expect(nonWebAll).not.toContain("auth.docs.example");

    for (const url of [
      "https://user:sentinel-password@auth.docs.example/",
      "https://sentinel-user@auth.docs.example/",
    ]) {
      const { reply, logged } = await answerLinkOpen(url);
      expect(JSON.stringify(reply)).toContain("Expected a URL with no user name or password");
      const all = JSON.stringify([reply, logged]);
      expect(all).toContain("url");
      expect(all).not.toContain("sentinel");
      expect(all).not.toContain("auth.docs.example");
    }
    expect(opened).toEqual([]);

    const logged: unknown[] = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      logged.push(message);
    });
    const waitReply = await Effect.runPromise(
      answerIpcMessage("signInReturn.wait", () => Effect.die("not reached"), {
        senderFrame: mainFrame,
        mainFrame,
        args: [
          {
            listenerId: "L",
            authorizationUrl: "ftp://auth.docs.example/authorize?state=one-time-state",
          },
        ],
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    const waitAll = JSON.stringify([waitReply, logged]);
    expect(waitAll).toContain("authorizationUrl");
    expect(waitAll).not.toContain("one-time-state");
    expect(waitAll).not.toContain("auth.docs.example");
  });
});

describe("isArtifactFrameUrl", () => {
  it("takes the artifact frame's document over http and https, and nothing else", () => {
    expect(isArtifactFrameUrl("http://127.0.0.1:4937/artifact-frame/")).toBe(true);
    expect(isArtifactFrameUrl("https://hercule.example/artifact-frame/")).toBe(true);
    expect(isArtifactFrameUrl("https://elsewhere.example/?leak=1")).toBe(false);
    expect(
      isArtifactFrameUrl("https://hercule.example/artifact-frame/fonts/onest-latin.woff2"),
    ).toBe(false);
    expect(isArtifactFrameUrl("data:text/html,<p>hi</p>")).toBe(false);
  });
});
