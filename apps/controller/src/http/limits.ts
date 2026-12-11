/**
 * The limits on a request body, enforced by the server (`server.ts`). A leaf
 * module, so a domain that needs a limit imports it without reaching the
 * routes.
 */
import { MAX_ATTACHMENT_BYTES } from "@hercule/contract";
import { MAX_SKILL_BYTES } from "@hercule/protocol";

/**
 * The largest request body the controller reads, in bytes, for every request
 * except an upload. `limitRequestBody` enforces it from the request's
 * `Content-Length`, before the body is read.
 *
 * The largest value the public API accepts is a workflow's YAML source, at most
 * 256K characters. Encoded as JSON, one character can take up to six bytes,
 * because JSON escapes a control character as, for example, `\u0001`. So a
 * source can need 1.5 MiB, and the cap is set above that. Any source within the
 * length limit then reaches the controller, and a source that is too long gets
 * a normal error in the error envelope instead of the bare `413`.
 *
 * Without a limit, an unauthenticated caller could push any number of bytes
 * into durable storage through a failed login's audit row. The limit wraps
 * the whole application, so it applies to every operation and to paths no
 * operation owns.
 */
export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

/**
 * The largest body of an upload: an image the controller stores, a user's
 * upload (`attachment.create`) or a runner's upload of a tool result's
 * attachment, or a skill's archive (`skill.import`). Bun enforces it on every
 * request as `maxRequestBodySize`, so it also bounds an upload sent without a
 * `Content-Length`.
 *
 * Bun takes one limit for the whole listener, so the routes share it. Both
 * caps are 10 MiB today; if they ever differ, the smaller one needs a check
 * of its own on its route.
 */
export const MAX_UPLOAD_BODY_BYTES = Math.max(MAX_ATTACHMENT_BYTES, MAX_SKILL_BYTES);
