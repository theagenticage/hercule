/**
 * What every GitHub event says about the thing it is about: the `subject`
 * block of its payload, its External Refs, and the web URL a person opens.
 *
 * A repository is always written as `owner/repo` in lowercase, in the subject
 * and in the refs. GitHub treats repository names case-insensitively, and a
 * repo Resource's canonical remote is lowercase too, so one repository has
 * one spelling everywhere: a filter on `subject.repo` and a `task.query` on a
 * ref both match whatever case GitHub reported.
 */
import { MAX_EVENT_TITLE_LENGTH, type EmittedEvent } from "@hercule/plugin-host";
import type { Schema } from "effect";
import type { GithubSubject } from "./kinds";
import { REPO_NAME_PATTERN } from "./repo-name";
import { cutText } from "./text";

/** The root of every web URL this plugin builds. */
const GITHUB_WEB_URL = "https://github.com";

/** An issue or a pull request inside one repository. */
export interface GithubItem {
  /** `owner/repo`, in any case; it is lowercased wherever it is written. */
  readonly repo: string;
  readonly kind: "issue" | "pr";
  readonly number: number;
  readonly title?: string;
  /** The login of the account that opened it. */
  readonly author?: string;
  /** GitHub's own word, such as `open` or `closed`. */
  readonly state?: string;
}

/** Returns the web URL of a repository. */
const buildRepoUrl = (repo: string): string => `${GITHUB_WEB_URL}/${repo.toLowerCase()}`;

/**
 * Returns the web URL of an issue or a pull request. GitHub's web paths say
 * `issues` for one and `pull`, singular, for the other.
 */
export const buildItemUrl = (item: GithubItem): string =>
  `${buildRepoUrl(item.repo)}/${item.kind === "pr" ? "pull" : "issues"}/${String(item.number)}`;

/** Returns the External Ref of a repository, such as `github:repo:owner/repo`. */
export const buildRepoRef = (repo: string): string => `github:repo:${repo.toLowerCase()}`;

/**
 * Returns the External Refs of an issue or a pull request: its own, such as
 * `github:issue:owner/repo#42` or `github:pr:owner/repo#87`, then its
 * repository's, so a filter can match either.
 */
const buildItemRefs = (item: GithubItem): ReadonlyArray<string> => [
  buildItemRef(item),
  buildRepoRef(item.repo),
];

/** Returns the External Ref of an issue or a pull request, such as `github:pr:owner/repo#87`. */
export const buildItemRef = (item: Pick<GithubItem, "repo" | "kind" | "number">): string =>
  `github:${item.kind}:${item.repo.toLowerCase()}#${String(item.number)}`;

/** The External Ref of an issue or a pull request, with the kind, the repository and the number captured. */
const ITEM_REF_PATTERN = new RegExp(`^github:(issue|pr):(${REPO_NAME_PATTERN})#(\\d+)$`);

/**
 * Parses the External Ref of an issue or a pull request, such as
 * `github:pr:owner/repo#87`. Returns undefined for any other string, and
 * for a repository name GitHub would not allow, because the repository is
 * put into a REST path as it is.
 */
export const parseItemRef = (
  ref: string,
): Pick<GithubItem, "repo" | "kind" | "number"> | undefined => {
  const match = ITEM_REF_PATTERN.exec(ref);
  if (match === null) return undefined;
  return {
    kind: match[1] as "issue" | "pr",
    repo: match[2]!.toLowerCase(),
    number: Number(match[3]),
  };
};

/**
 * Splits `owner/repo` into its owner and its repository name. A string with
 * no slash has an empty name.
 */
export const splitRepoName = (repo: string): { readonly owner: string; readonly name: string } => {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, name };
};

/** The External Ref of a repository, with the `owner/repo` captured. */
const REPO_REF_PATTERN = new RegExp(`^github:repo:(${REPO_NAME_PATTERN})$`);

/**
 * Parses the External Ref of a repository, such as `github:repo:owner/repo`,
 * and returns `owner/repo` in lowercase. Returns undefined for any other
 * string, and for a repository name GitHub would not allow.
 */
export const parseRepoRef = (ref: string): string | undefined =>
  REPO_REF_PATTERN.exec(ref)?.[1]?.toLowerCase();

/** Returns the `subject` block of an event about an issue or a pull request. */
const buildItemSubject = (item: GithubItem): GithubSubject => ({
  repo: item.repo.toLowerCase(),
  number: item.number,
  ...(item.title === undefined ? {} : { title: item.title }),
  ...(item.author === undefined ? {} : { author: item.author }),
  ...(item.state === undefined ? {} : { state: item.state }),
  url: buildItemUrl(item),
});

/**
 * Returns the `subject` block of an event about a repository as a whole, or
 * about something inside it this plugin has no ref for, such as a release.
 */
export const buildRepoSubject = (repo: string, title?: string): GithubSubject => ({
  repo: repo.toLowerCase(),
  ...(title === undefined ? {} : { title }),
  url: buildRepoUrl(repo),
});

/**
 * Returns how an event's title names an issue or a pull request:
 * `owner/repo#42`, the way GitHub writes a cross-repository reference.
 */
export const buildItemPlace = (item: Pick<GithubItem, "repo" | "number">): string =>
  `${item.repo.toLowerCase()}#${String(item.number)}`;

/** What a feed knows about one event before the subject, refs and URL are added. */
export interface EventFacts {
  readonly kind: string;
  readonly dedupKey: string;
  readonly occurredAt: string;
  /** One line saying what happened, such as "marta requested your review on acme/webshop#1293". */
  readonly title: string;
  /** The login of who caused the event, or null when GitHub does not say. */
  readonly author: string | null;
  /** The payload's fields beside `subject`, such as `added` and `removed` for a label kind. */
  readonly fields?: Readonly<Record<string, unknown>>;
  readonly raw: Schema.JsonObject;
}

/**
 * Builds the event a feed emits about an issue or a pull request: the payload
 * is the item's subject block plus the kind's own fields, and the refs and
 * URL are the item's.
 */
export const buildItemEvent = (item: GithubItem, facts: EventFacts): EmittedEvent => {
  const subject = buildItemSubject(item);
  return {
    kind: facts.kind,
    dedupKey: facts.dedupKey,
    occurredAt: facts.occurredAt,
    payload: { subject, ...facts.fields },
    refs: buildItemRefs(item),
    url: subject.url,
    raw: facts.raw,
    title: cutText(facts.title, MAX_EVENT_TITLE_LENGTH),
    author: facts.author,
  };
};

/**
 * Builds the event a feed emits about a repository as a whole, or about
 * something inside it this plugin has no ref for, such as a release: the
 * payload is the repository's subject block, titled `title`, plus the kind's
 * own fields, and the refs and URL are the repository's.
 */
export const buildRepoEvent = (repo: string, title: string, facts: EventFacts): EmittedEvent => {
  const subject = buildRepoSubject(repo, title);
  return {
    kind: facts.kind,
    dedupKey: facts.dedupKey,
    occurredAt: facts.occurredAt,
    payload: { subject, ...facts.fields },
    refs: [buildRepoRef(repo)],
    url: subject.url,
    raw: facts.raw,
    title: cutText(facts.title, MAX_EVENT_TITLE_LENGTH),
    author: facts.author,
  };
};
