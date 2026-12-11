/**
 * The messages between an artifact's frame and the app that hosts it (spec 13,
 * "The artifact frame"). The frame is a sandboxed page served at
 * `/artifact-frame/`, with an opaque origin, so its messages prove nothing
 * about who wrote them: a host takes a message only from its own frame's
 * window (`event.source`), decodes it here, and treats every value as the
 * page's own, which an agent wrote.
 *
 * Host to frame: `theme` (CSS variables, posted again on every theme change)
 * and `render` (once per frame). Frame to host: `ready`, `height`, `error`,
 * `send` and `open`.
 */
import { MAX_PROMPT_LENGTH } from "@hercule/contract";
import { Schema } from "effect";

/** Sets the frame's CSS variables, on the document root. The page is never drawn again. */
export interface ThemeMessage {
  readonly type: "theme";
  readonly vars: Readonly<Record<string, string>>;
}

/**
 * Draws the page, once per frame. `input` is true only when the revision
 * takes input and the frame is shown in its own thread.
 */
export interface RenderMessage {
  readonly type: "render";
  readonly html: string;
  readonly data: unknown;
  readonly input: boolean;
}

export type HostMessage = ThemeMessage | RenderMessage;

/** The tallest height a host takes from a frame, in CSS pixels. */
export const MAX_FRAME_HEIGHT = 20_000;

/** The longest error text a host shows under a frame. */
export const MAX_FRAME_ERROR_LENGTH = 500;

const FrameMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("height"), height: Schema.Finite }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("send"),
    text: Schema.String.check(Schema.isBetweenLength(1, MAX_PROMPT_LENGTH)),
  }),
  Schema.Struct({ type: Schema.Literal("open"), url: Schema.String }),
]);

export type FrameMessage = Schema.Schema.Type<typeof FrameMessage>;

const decode = Schema.decodeUnknownOption(FrameMessage);

/** The schemes a frame's link may open, outside the app. */
const OPENABLE = /^(https?|mailto):/i;

/**
 * Reads what a frame posted. Returns `undefined` for anything that is not a
 * frame message, a send that is empty or too long, and a link the app does
 * not open. A height is clamped to 0 to `MAX_FRAME_HEIGHT`, and an error cut
 * to `MAX_FRAME_ERROR_LENGTH`.
 */
export const readFrameMessage = (data: unknown): FrameMessage | undefined => {
  const message = decode(data);
  if (message._tag === "None") return undefined;
  const value = message.value;
  switch (value.type) {
    case "height":
      return { type: "height", height: Math.min(Math.max(value.height, 0), MAX_FRAME_HEIGHT) };
    case "error":
      return { type: "error", message: value.message.slice(0, MAX_FRAME_ERROR_LENGTH) };
    case "open":
      return OPENABLE.test(value.url) ? value : undefined;
    default:
      return value;
  }
};

/**
 * The message "Ask agent to fix" sends to the thread for a page's `error`:
 * which revision failed, by the reference the agent put, and the error as
 * the page reported it.
 */
export const formatArtifactFixRequest = ({
  artifactId,
  revision,
  title,
  error,
}: {
  readonly artifactId: string;
  readonly revision: number;
  readonly title: string;
  readonly error: string;
}): string =>
  `The artifact ${JSON.stringify(title)} (artifact:${artifactId}@${String(revision)}) shows this error. Please fix it.\n\n\`\`\`\n${error}\n\`\`\``;
