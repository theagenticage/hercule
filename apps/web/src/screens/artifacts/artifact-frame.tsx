/**
 * An Artifact Revision drawn in its frame (spec 13 §13, spec 14 §Artifacts):
 * the sandboxed page at `/artifact-frame/`, which the app posts the theme and
 * the revision into, and the error under it. Inline blocks, the Artifacts
 * surface and full screen all draw a revision with `ArtifactFrame`.
 *
 * The frame's page was written by an agent, so the app takes a message only
 * from the frame's own window, decoded by `readFrameMessage`, and acts on a
 * `send` or an `open` only after a click or key press in the frame itself
 * (`isActedOn`). A send also needs a revision that takes input, shown in its
 * own thread (`canFrameSend`). The web app cannot stop a page from navigating
 * its own frame away; it sees the second `load` only after the request left,
 * and then replaces the frame with an error.
 */
import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useMutation } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  buildFrameTheme,
  canFrameSend,
  createFrameHeights,
  createLiveFrames,
  formatArtifactFixRequest,
  readFrameMessage,
  type FramePlace,
  type FrameThemeVar,
  type FrameMessage,
  type ThemeMessage,
} from "@hercule/client-core/artifacts";
import type { ArtifactWithRevision, SessionInputPayload } from "@hercule/contract";
import { useElementWidth } from "@hercule/ui";
import { useStableCallback } from "../use-stable-callback";
import { ArtifactViewerContext } from "./artifact-host";

/** The window's live frames and the heights they last reported, shared by every place a frame shows. */
const liveFrames = createLiveFrames();
const frameHeights = createFrameHeights();

/** The web app's token each frame variable takes its value from. */
const WEB_TOKENS: Readonly<Record<FrameThemeVar, string>> = {
  "--ink": "--ink",
  "--muted": "--muted",
  "--faint": "--faint",
  // The web app's one colour for what can be acted on is its live colour.
  "--accent": "--live",
  "--accent-ink": "--live",
  "--accent-fg": "--raised",
  "--surface": "--surface",
  "--sunken": "--bg",
  "--raised": "--raised",
  "--line": "--line",
  "--line-soft": "--line-soft",
  "--divider": "--line",
  "--hover": "--line-soft",
  "--selected": "--line",
  "--ok": "--ok",
  "--fail": "--fail",
  "--control-edge": "--line",
  "--font-ui": "--sans",
  "--font-mono": "--mono",
};

/** Returns the theme the document shows, by the colour scheme its tokens set. */
const readMode = (): "dark" | "light" =>
  getComputedStyle(document.documentElement).colorScheme === "dark" ? "dark" : "light";

/** Calls `listener` when the theme choice or the system's appearance changes. */
const subscribeToMode = (listener: () => void): (() => void) => {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const media = matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", listener);
  return () => {
    observer.disconnect();
    media.removeEventListener("change", listener);
  };
};

/** Returns the `theme` message of the theme the document shows, new on every theme change. */
const useFrameTheme = (): ThemeMessage => {
  const mode = useSyncExternalStore(subscribeToMode, readMode);
  return useMemo(() => {
    const style = getComputedStyle(document.documentElement);
    return buildFrameTheme((name) => style.getPropertyValue(WEB_TOKENS[name]).trim(), mode);
  }, [mode]);
};

/** What an error line says when the page navigated its frame away. */
const NAVIGATED = "This artifact tried to open another page";

/**
 * Checks that the user just clicked or pressed a key in `frame` (spec 13
 * section 13). The page may post without `hercule.send`, which checks its own
 * activation, so the app checks again. Activation alone is not enough: opening
 * the thread was a click too. A click or key press in the frame also gives
 * it the focus, which a page cannot take on its own.
 */
const isActedOn = (frame: HTMLIFrameElement): boolean =>
  navigator.userActivation.isActive && document.activeElement === frame;

/**
 * Draws `artifact`'s revision in a frame in `place`, at the height its page
 * reports, with the page's error under it. An inline frame is live only
 * while it is on screen and within the window's budget; otherwise it keeps
 * its last height, empty. The error offers "Ask agent to fix", which sends
 * it to the thread the frame is shown in.
 *
 * A page is drawn once, with what it may do, so another artifact, another
 * revision, or a change in whether it may send to the thread it is shown in
 * draws a new frame.
 */
export function ArtifactFrame({
  artifact,
  place,
}: {
  readonly artifact: ArtifactWithRevision;
  readonly place: FramePlace;
}): JSX.Element {
  const viewer = useContext(ArtifactViewerContext);
  const input = canFrameSend(artifact, artifact.revision, viewer?.sessionId);
  return (
    <DrawnFrame
      key={`${artifact.id}@${String(artifact.revision.revision)}:${String(input)}`}
      artifact={artifact}
      place={place}
      input={input}
    />
  );
}

function DrawnFrame({
  artifact,
  place,
  input,
}: {
  readonly artifact: ArtifactWithRevision;
  readonly place: FramePlace;
  readonly input: boolean;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_shell" });
  const viewer = useContext(ArtifactViewerContext);
  const key = useId();
  const hostRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { observeElement, width = 0 } = useElementWidth();
  const theme = useFrameTheme();
  const [reported, setReported] = useState<number | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [navigated, setNavigated] = useState(false);
  const live = useSyncExternalStore(liveFrames.subscribe, () => liveFrames.isLive(key));
  const { revision } = artifact;
  const reference = { artifactId: artifact.id, revision: revision.revision };
  const sendInput = ({ sessionId, payload }: { sessionId: string; payload: SessionInputPayload }) =>
    client.session.input({ params: { id: sessionId }, payload });
  const send = useMutation({ mutationFn: sendInput });
  const fix = useMutation({ mutationFn: sendInput });

  const receive = useStableCallback((message: FrameMessage, frame: HTMLIFrameElement): void => {
    switch (message.type) {
      case "ready":
        frame.contentWindow?.postMessage(theme, "*");
        frame.contentWindow?.postMessage(
          { type: "render", html: revision.html, data: revision.data, input },
          "*",
        );
        return;
      case "height":
        frameHeights.keep(reference, width, message.height);
        setReported(message.height);
        return;
      case "error":
        setProblem(message.message);
        return;
      case "send":
        if (!input || !isActedOn(frame)) return;
        send.mutate({
          sessionId: artifact.sessionId,
          payload: {
            text: message.text,
            context: [{ kind: "artifact", ...reference }],
          },
        });
        return;
      case "open":
        if (isActedOn(frame)) window.open(message.url, "_blank", "noopener");
        return;
    }
  });

  // Inline, a frame is shown while it is on screen; in the pane and full screen, while mounted.
  useEffect(() => {
    if (place !== "inline") {
      liveFrames.show(key, place);
    } else {
      const observer = new IntersectionObserver(([entry]) => {
        if (entry?.isIntersecting === true) liveFrames.show(key, place);
        else liveFrames.hide(key);
      });
      observer.observe(hostRef.current!);
      return () => {
        observer.disconnect();
        liveFrames.hide(key);
      };
    }
    return () => {
      liveFrames.hide(key);
    };
  }, [key, place]);

  // The app listens before it appends the frame, so it cannot miss `ready`.
  useEffect(() => {
    if (!live || navigated) return undefined;
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    // Where the browser supports it, the page cannot take the focus the send gate reads.
    frame.setAttribute("allow", "focus-without-user-activation 'none'");
    frame.src = "/artifact-frame/";
    frame.title = revision.title;
    frame.className = "block size-full border-0";
    const listen = (event: MessageEvent): void => {
      if (event.source !== frame.contentWindow) return;
      const message = readFrameMessage(event.data);
      if (message !== undefined) receive(message, frame);
    };
    let loads = 0;
    const onLoad = (): void => {
      loads += 1;
      if (loads > 1) setNavigated(true);
    };
    window.addEventListener("message", listen);
    frame.addEventListener("load", onLoad);
    hostRef.current!.append(frame);
    frameRef.current = frame;
    return () => {
      window.removeEventListener("message", listen);
      frame.remove();
      frameRef.current = null;
    };
  }, [live, navigated, receive, revision.title]);

  // A theme change sets the page's variables; the page is not drawn again.
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(theme, "*");
  }, [theme]);

  const failed = navigated
    ? NAVIGATED
    : (problem ??
      (send.error === null ? undefined : `Could not send: ${readErrorMessage(send.error)}`));
  const height = navigated ? 0 : (frameHeights.read(reference, width) ?? reported ?? 0);
  return (
    <div ref={observeElement}>
      <div ref={hostRef} style={{ height }} />
      {failed === undefined ? null : (
        <div
          role="alert"
          className="mt-2 flex items-start gap-3 rounded-card border border-line-soft px-3 py-2 text-row"
        >
          <p className="min-w-0 flex-1 wrap-break-word">
            <span className="text-fail">Error</span>{" "}
            <span className="font-mono text-fine text-muted">{failed}</span>
          </p>
          {fix.error === null ? null : (
            <span className="shrink-0 text-meta text-fail">
              Could not ask: {readErrorMessage(fix.error)}
            </span>
          )}
          {viewer === undefined ? null : fix.isSuccess ? (
            <span className="shrink-0 text-meta text-faint">Sent to the agent</span>
          ) : (
            <button
              type="button"
              disabled={fix.isPending}
              onClick={() => {
                fix.mutate({
                  sessionId: viewer.sessionId,
                  payload: {
                    text: formatArtifactFixRequest({
                      ...reference,
                      title: revision.title,
                      error: failed,
                    }),
                  },
                });
              }}
              className="shrink-0 cursor-pointer rounded-control px-1.5 text-meta font-emph text-ink hover:bg-line-soft focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live disabled:cursor-default disabled:opacity-50"
            >
              Ask agent to fix
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A quiet square button with an icon, for the actions in an artifact's header. */
export function ArtifactButton({
  label,
  onClick,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  /** The icon's paths, drawn on a 12 by 12 grid. */
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-control text-faint hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
    >
      <svg
        viewBox="0 0 12 12"
        className="size-3"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {children}
      </svg>
    </button>
  );
}

/** The icon of "Full screen": four corners pointing out. */
export const FULL_SCREEN_ICON = <path d="M1.5 4.5v-3h3M10.5 4.5v-3h-3M1.5 7.5v3h3M10.5 7.5v3h-3" />;

/** Returns the line that says a revision's page may send to this thread, when it may. */
export function CanSendMark({ artifact }: { readonly artifact: ArtifactWithRevision }) {
  const viewer = useContext(ArtifactViewerContext);
  return canFrameSend(artifact, artifact.revision, viewer?.sessionId) ? (
    <span className="shrink-0 text-meta text-faint">can send to this thread</span>
  ) : null;
}

/**
 * Draws `artifact`'s revision over the whole window, under a header with its
 * title and the button that leaves; Esc leaves too. The page scrolls when it
 * is taller than the window.
 */
export function FullScreenArtifact({
  artifact,
  onClose,
}: {
  readonly artifact: ArtifactWithRevision;
  readonly onClose: () => void;
}): JSX.Element {
  const headingId = useId();
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      tabIndex={-1}
      ref={(dialog) => {
        dialog?.focus();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onClose();
      }}
      className="fixed inset-0 z-50 flex flex-col bg-bg outline-none"
    >
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line-soft pr-3 pl-5">
        <h2 id={headingId} className="min-w-0 truncate text-body font-emph text-ink">
          {artifact.revision.title}
        </h2>
        <span className="shrink-0 text-meta text-muted">revision {artifact.revision.revision}</span>
        <CanSendMark artifact={artifact} />
        <span className="ml-auto">
          <ArtifactButton label="Leave full screen" onClick={onClose}>
            <path d="M3 3l6 6M9 3l-6 6" />
          </ArtifactButton>
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-[1200px]">
          <ArtifactFrame artifact={artifact} place="fullScreen" />
        </div>
      </div>
    </div>,
    document.body,
  );
}
