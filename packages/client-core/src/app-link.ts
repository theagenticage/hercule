/**
 * Internal links to objects inside the app, written as standard Markdown links
 * with a `hercule://` URI scheme: `[Title](hercule://<kind>/<target>)`.
 *
 * The wire format is plain text everywhere — transcripts, prompts, assistant
 * conversations, discussions and wiki pages — so no API or protocol schema
 * changes are needed. Clients parse these links into typed `appLink` nodes and
 * render them as clickable chips that navigate in-app.
 */
import { findMarkdownCodeRanges, isExternalRef, isId } from "@hercule/contract";
import { decodeCharacterReferences } from "./markdown-text";
import type { MarkdownInline } from "./markdown-tree";

/** The URI scheme prefix used for internal links. */
export const APP_LINK_URI_PREFIX = "hercule://";

/** The kinds of objects an internal link can target. */
export const APP_LINK_KINDS = [
  "session",
  "workflow",
  "run",
  "task",
  "assistant",
  "discussion",
  "wiki",
  "project",
  "machine",
  "inbox",
] as const;

export type AppLinkKind = (typeof APP_LINK_KINDS)[number];

/** A validated internal link target. */
export interface AppLink {
  readonly kind: AppLinkKind;
  readonly target: string;
}

/** One internal link found in raw Markdown text, with its source span. */
export interface AppLinkMatch extends AppLink {
  readonly start: number;
  readonly end: number;
  /** The exact slice of source text (`text.slice(start, end)`). */
  readonly raw: string;
  /** The decoded label text, or `undefined` for an autolink or bare URI. */
  readonly label: string | undefined;
}

const APP_LINK_KIND_SET: ReadonlySet<string> = new Set(APP_LINK_KINDS);

const KIND_LABELS: Readonly<Record<AppLinkKind, string>> = {
  session: "Thread",
  workflow: "Workflow",
  run: "Run",
  task: "Task",
  assistant: "Assistant",
  discussion: "Discussion",
  wiki: "Wiki",
  project: "Project",
  machine: "Machine",
  inbox: "Inbox",
};

/**
 * Matches a bare UUIDv7 app link in prose text: `hercule://<uuid-kind>/<uuidv7>`,
 * bounded on both sides so a longer token (such as a 37-character id or a word
 * glued to the scheme) does not match. Bare `inbox` links are excluded because
 * External Refs can end in punctuation like `.` or `)`.
 */
const BARE_UUID_LINK_PATTERN =
  /(?<![A-Za-z0-9_-])hercule:\/\/(session|workflow|run|task|assistant|discussion|wiki|project|machine)\/([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?![A-Za-z0-9_-])/gi;

/**
 * Matches any candidate app link in raw Markdown prose:
 * - labeled link `[label](hercule://...)` (label may contain escaped chars, no unescaped `]` or newlines)
 * - angle-bracket autolink `<hercule://...>`
 * - bare UUIDv7 link `hercule://<uuid-kind>/<uuidv7>`
 */
const RAW_APP_LINK_PATTERN =
  /\[((?:\\[\s\S]|[^\]\r\n])*)\]\((hercule:\/\/[^)\s]+)\)|<(hercule:\/\/[^>\s]+)>|(?<![A-Za-z0-9_-])(hercule:\/\/(?:session|workflow|run|task|assistant|discussion|wiki|project|machine)\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?![A-Za-z0-9_-])/gi;

/** Characters in an `inbox` External Ref that are percent-encoded inside a link destination. */
const INBOX_TARGET_ENCODE_PATTERN = /[^A-Za-z0-9:/#._-]/gu;

/** Characters in a link label that need backslash-escaping in Markdown. */
const LABEL_ESCAPE_PATTERN = /[\\[\]<>*_`~&]/g;

/** Unescapes backslash-escaped ASCII punctuation in a Markdown link label. */
const LABEL_UNESCAPE_PATTERN = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

/** Returns the human-readable noun for `kind`. */
export const describeAppLinkKind = (kind: AppLinkKind): string => KIND_LABELS[kind];

/** Returns the fallback display label for an internal link with no explicit label. */
export const describeAppLinkFallback = (kind: AppLinkKind, target: string): string =>
  kind === "inbox" ? target : `${KIND_LABELS[kind]} · ${target.slice(-8)}`;

/**
 * Parses `uri` as a `hercule://<kind>/<target>` internal link. Returns the
 * validated `{ kind, target }`, or `undefined` when `uri` does not use the
 * scheme, names an unknown kind, or carries an invalid id or External Ref.
 *
 * Parses by string prefix rather than `new URL()` so `#`, `?` and `/` inside
 * an `inbox` External Ref stay intact. Percent-decodes `inbox` targets once
 * before validating against `isExternalRef`.
 */
export const parseAppLinkUri = (uri: string): AppLink | undefined => {
  if (uri.length <= APP_LINK_URI_PREFIX.length) return undefined;
  if (uri.slice(0, APP_LINK_URI_PREFIX.length).toLowerCase() !== APP_LINK_URI_PREFIX) {
    return undefined;
  }
  const rest = uri.slice(APP_LINK_URI_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  const kind = rest.slice(0, slash).toLowerCase();
  if (!APP_LINK_KIND_SET.has(kind)) return undefined;
  const rawTarget = rest.slice(slash + 1);
  if (kind === "inbox") {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawTarget);
    } catch {
      return undefined;
    }
    return isExternalRef(decoded) ? { kind: "inbox", target: decoded } : undefined;
  }
  return isId(rawTarget) ? { kind: kind as AppLinkKind, target: rawTarget } : undefined;
};

/** Percent-encodes one character of an `inbox` External Ref, including parens that `encodeURIComponent` leaves bare. */
const encodeInboxCharacter = (character: string): string => {
  if (character === "(") return "%28";
  if (character === ")") return "%29";
  if (character === "'") return "%27";
  return encodeURIComponent(character);
};

/**
 * Formats `kind` and `target` as a canonical `hercule://<kind>/<target>` URI.
 * For `inbox` targets, percent-encodes characters that could break Markdown
 * link destinations (`(`, `)`, `&`, `%`, `<`, `>`, whitespace, non-ASCII) while
 * keeping `:`, `/`, `#`, `.`, `_`, `-` readable.
 */
export const formatAppLinkUri = (kind: AppLinkKind, target: string): string => {
  if (kind === "inbox") {
    const encoded = target.replace(INBOX_TARGET_ENCODE_PATTERN, encodeInboxCharacter);
    return `${APP_LINK_URI_PREFIX}inbox/${encoded}`;
  }
  return `${APP_LINK_URI_PREFIX}${kind}/${target}`;
};

/**
 * Formats an internal link as a safe Markdown link `[label](hercule://...)`.
 *
 * Flattens newlines and whitespace in `label`, escapes Markdown/HTML characters,
 * and encodes `$` as `&#36;` so a copied title containing `$review` never
 * triggers Skill Reference scanning when pasted into a thread.
 */
export const formatAppLink = (kind: AppLinkKind, target: string, label: string): string => {
  const clean = label.replace(/\s+/g, " ").trim() || describeAppLinkFallback(kind, target);
  const escaped = clean.replace(LABEL_ESCAPE_PATTERN, "\\$&").replaceAll("$", "&#36;");
  return `[${escaped}](${formatAppLinkUri(kind, target)})`;
};

/** Decodes the label text of a raw Markdown link `[label](...)` to plain display text. */
const decodeRawLabel = (rawLabel: string): string | undefined => {
  const unescaped = decodeCharacterReferences(
    rawLabel.replace(LABEL_UNESCAPE_PATTERN, "$1"),
  ).trim();
  return unescaped === "" ? undefined : unescaped;
};

/**
 * Splits `text` into text and `appLink` inline nodes for bare UUIDv7 URIs
 * (`hercule://<kind>/<uuidv7>`). Returns `[ { type: "text", text } ]` when no
 * bare URI is present.
 */
export const splitBareAppLinks = (text: string): MarkdownInline[] => {
  if (!text.toLowerCase().includes(APP_LINK_URI_PREFIX)) {
    return text === "" ? [] : [{ type: "text", text }];
  }
  const parts: MarkdownInline[] = [];
  let from = 0;
  for (const match of text.matchAll(BARE_UUID_LINK_PATTERN)) {
    const parsed = parseAppLinkUri(match[0]);
    if (parsed === undefined) continue;
    const start = match.index;
    if (start > from) parts.push({ type: "text", text: text.slice(from, start) });
    parts.push({ type: "appLink", kind: parsed.kind, target: parsed.target, label: undefined });
    from = start + match[0].length;
  }
  if (from === 0) return text === "" ? [] : [{ type: "text", text }];
  if (from < text.length) parts.push({ type: "text", text: text.slice(from) });
  return parts;
};

/**
 * Finds every valid internal link in `text` outside Markdown code blocks and
 * inline code spans, in document order. Used by the composer so its chip
 * detection agrees with the Markdown parser on code spans and link syntax.
 */
export const findAppLinks = (text: string): ReadonlyArray<AppLinkMatch> => {
  if (!text.toLowerCase().includes(APP_LINK_URI_PREFIX)) return [];
  const codeRanges = findMarkdownCodeRanges(text);
  const matches: AppLinkMatch[] = [];
  let nextRange = 0;

  for (const match of text.matchAll(RAW_APP_LINK_PATTERN)) {
    const start = match.index;
    const raw = match[0];
    const end = start + raw.length;
    while (nextRange < codeRanges.length && codeRanges[nextRange]!.end <= start) nextRange += 1;
    if (nextRange < codeRanges.length && codeRanges[nextRange]!.start < end) continue;

    const rawLabel = match[1];
    const labeledHref = match[2];
    const autolinkHref = match[3];
    const bareHref = match[4];

    if (labeledHref !== undefined) {
      const parsed = parseAppLinkUri(decodeCharacterReferences(labeledHref));
      if (parsed === undefined) continue;
      const decodedLabel = decodeRawLabel(rawLabel ?? "");
      const label = decodedLabel === labeledHref ? undefined : decodedLabel;
      matches.push({ start, end, raw, kind: parsed.kind, target: parsed.target, label });
    } else if (autolinkHref !== undefined) {
      const parsed = parseAppLinkUri(autolinkHref);
      if (parsed === undefined) continue;
      matches.push({ start, end, raw, kind: parsed.kind, target: parsed.target, label: undefined });
    } else if (bareHref !== undefined) {
      const parsed = parseAppLinkUri(bareHref);
      if (parsed === undefined) continue;
      matches.push({ start, end, raw, kind: parsed.kind, target: parsed.target, label: undefined });
    }
  }
  return matches;
};
