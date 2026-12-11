/**
 * One Artifact Revision's page, in the sandboxed artifact frame the controller
 * serves at `/artifact-frame/` (spec 13 §The artifact frame, spec 17
 * §Artifacts).
 *
 * The app reads the revision with its own token and posts it into the frame,
 * so no token is ever in a frame's URL. A frame costs memory in a renderer
 * process, so the window keeps at most four live (`createLiveFrames`), shared
 * by the replies, the side pane and full screen. A frame that is not live is
 * an empty box at the page's last height (`createFrameHeights`), so the
 * transcript does not jump; its page state is lost.
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type JSX } from "react";
import { useRouteContext } from "@tanstack/react-router";
import {
  buildFrameTheme,
  createFrameHeights,
  createLiveFrames,
  readFrameMessage,
  type FramePlace,
  type HostMessage,
  type ThemeMessage,
} from "@hercule/client-core/artifacts";
import type { ArtifactRevision } from "@hercule/contract";
import { useStableCallback } from "../../app/use-stable-callback";

const liveFrames = createLiveFrames();
const frameHeights = createFrameHeights();

/** The height of a frame whose page has reported none yet, in CSS pixels. */
const FIRST_HEIGHT = 160;

/** Returns the theme a frame inside `element` wears: the app's variables there, and its mode's series. */
const readTheme = (element: Element): ThemeMessage => {
  const style = getComputedStyle(element);
  return buildFrameTheme(
    (name) => style.getPropertyValue(name).trim(),
    style.colorScheme === "dark" ? "dark" : "light",
  );
};

/**
 * Renders `revision` of the artifact `artifactId` in a frame shown in
 * `place`. `input` is whether the page may send (`canFrameSend`).
 *
 * The frame is made once it may be live, and the app listens to it before it
 * is added, because its `ready` can come at once. Then it takes from the
 * frame's own window only, and only what `readFrameMessage` reads:
 *
 * - `ready`: the theme, then the page; the theme again on every theme change;
 * - `height`: the box's height, kept for the next time the frame is drawn;
 * - `error`: passed to `onError`;
 * - `send`: passed to `onSend`, only when `input` is set, the user clicked
 *   or pressed a key in the app within the last few seconds, and the focus is
 *   in the frame. A page can post to the app without `hercule.send`, so the
 *   app checks for itself (spec 13 §13);
 * - `open`: opened in the browser, through main, under the same two checks.
 */
export function ArtifactFrame({
  artifactId,
  revision,
  input,
  place,
  onError,
  onSend,
}: {
  readonly artifactId: string;
  readonly revision: ArtifactRevision;
  readonly input: boolean;
  readonly place: FramePlace;
  readonly onError: (message: string) => void;
  readonly onSend: (text: string) => void;
}): JSX.Element {
  const { url } = useRouteContext({ from: "/_connected" }).controller;
  const key = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const live = useSyncExternalStore(liveFrames.subscribe, () => liveFrames.isLive(key));
  const [width, setWidth] = useState(0);
  const [reported, setReported] = useState<number>();
  const reference = { artifactId, revision: revision.revision };
  const height = reported ?? frameHeights.read(reference, width) ?? FIRST_HEIGHT;
  const reportError = useStableCallback(onError);
  const send = useStableCallback(onSend);

  // A frame asks to be live each time it comes into view, so the most recently
  // seen frames are the live ones. A reply's frame gives up its place when it
  // scrolls out of view, so no page runs off screen; every frame does when it
  // unmounts.
  useEffect(() => {
    const box = boxRef.current!;
    const seen = new IntersectionObserver(([entry]) => {
      if (entry!.isIntersecting) liveFrames.show(key, place);
      else if (place === "inline") liveFrames.hide(key);
    });
    const resized = new ResizeObserver(() => {
      setWidth(box.clientWidth);
    });
    seen.observe(box);
    resized.observe(box);
    return () => {
      seen.disconnect();
      resized.disconnect();
      liveFrames.hide(key);
    };
  }, [key, place]);

  useEffect(() => {
    if (!live) return;
    const box = boxRef.current!;
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.title = revision.title;
    iframe.src = new URL("/artifact-frame/", url).href;
    const post = (message: HostMessage): void => {
      iframe.contentWindow?.postMessage(message, "*");
    };
    // Opening the thread is itself a click, so activation alone would let a page send as it
    // loads. The focus check narrows that, but Electron 44 lets the frame focus itself by
    // script, so it is a mitigation, not a guarantee (spec 13 §13).
    const isActedOn = (): boolean =>
      navigator.userActivation.isActive && document.activeElement === iframe;
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== iframe.contentWindow) return;
      const message = readFrameMessage(event.data);
      switch (message?.type) {
        case "ready":
          post(readTheme(box));
          post({ type: "render", html: revision.html, data: revision.data, input });
          return;
        case "height":
          frameHeights.keep(
            { artifactId, revision: revision.revision },
            box.clientWidth,
            message.height,
          );
          setReported(message.height);
          return;
        case "error":
          reportError(message.message);
          return;
        case "send":
          if (input && isActedOn()) send(message.text);
          return;
        case "open":
          if (isActedOn()) window.open(message.url, "_blank", "noreferrer");
          return;
      }
    };
    // theme-init.js switches the theme by setting `data-theme` on the root.
    const themes = new MutationObserver(() => {
      post(readTheme(box));
    });
    themes.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    window.addEventListener("message", onMessage);
    box.append(iframe);
    return () => {
      window.removeEventListener("message", onMessage);
      themes.disconnect();
      iframe.remove();
    };
  }, [live, url, artifactId, revision, input, reportError, send]);

  return <div ref={boxRef} className="artifact-frame" style={{ height }} />;
}
