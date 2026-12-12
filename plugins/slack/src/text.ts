/**
 * Slack's message text, made readable. Slack writes a mention as `<@U0123>`,
 * a channel as `<#C0123|general>` and a link as `<https://…|label>`, and
 * escapes `&`, `<` and `>`. A person reads `@Marta`, `#general` and the
 * label instead.
 */

/** Matches one of Slack's `<…>` tokens. */
const TOKEN = /<([^<>]+)>/g;

/** Matches a user id inside a mention token. */
const USER_MENTION = /<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g;

/**
 * Returns the ids of the users the text mentions, each once, in the order
 * they first appear.
 */
export const listMentionedUsers = (text: string): ReadonlyArray<string> => [
  ...new Set([...text.matchAll(USER_MENTION)].map((match) => match[1]!)),
];

/**
 * Returns the text with every token written as a person reads it.
 * `nameOf` returns the name of a user id, or undefined when it is not known,
 * in which case the label Slack put in the token is used, else "someone".
 */
export const renderSlackText = (
  text: string,
  nameOf: (userId: string) => string | undefined,
): string =>
  text
    .replace(TOKEN, (_token, inner: string) => {
      const [target = "", label] = inner.split("|", 2);
      if (target.startsWith("@")) return `@${nameOf(target.slice(1)) ?? label ?? "someone"}`;
      if (target.startsWith("#")) return label === undefined ? "#channel" : `#${label}`;
      // `<!here>`, `<!channel>`, `<!subteam^S0123|@design>`, `<!date^…|fallback>`.
      if (target.startsWith("!")) return label ?? `@${target.slice(1)}`;
      return label ?? target;
    })
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** Matches a run of text Slack marks bold, italic or struck: `*a*`, `_a_`, `~a~`, not inside a word. */
const EMPHASIS = /(^|[^\w*_~])([*_~])(\S(?:[^\n]*?\S)?)\2(?![\w*_~])/g;

/**
 * Returns the text without Slack's formatting marks, for a title, which shows
 * no formatting: code's backticks, and the marks around bold, italic and
 * struck text. A mark inside a word, as in `checkout_v2`, stays.
 */
export const stripFormatting = (text: string): string =>
  text.replaceAll("`", "").replace(EMPHASIS, "$1$3");

/** Returns the text on one line: each run of whitespace becomes one space, and the ends are trimmed. */
export const collapseWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Returns `text` cut to at most `max` characters, ending in "…" when it was cut. */
export const cutText = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** Returns a Slack timestamp (`1765530000.001200`, seconds) as an ISO 8601 timestamp. */
export const slackTsToIso = (ts: string): string =>
  new Date(Math.floor(Number(ts) * 1000)).toISOString();
