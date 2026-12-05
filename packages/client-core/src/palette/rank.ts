import {
  foldField,
  mapToOriginalRanges,
  matchToken,
  splitTokens,
  type FoldedField,
} from "./field-match";

export type PaletteKind = "command" | "thread" | "task" | "project";

/** Something the command palette can show and find: a command, a thread or a project. */
export interface PaletteItem {
  readonly key: string;
  readonly kind: PaletteKind;
  readonly title: string;
  readonly role?: string | null;
  readonly projectName?: string | null;
  readonly keywords?: ReadonlyArray<string>;
  /** Epoch milliseconds of the last activity. */
  readonly activityAt?: number;
  /** Epoch milliseconds of when the user last opened it. */
  readonly openedAt?: number;
  /** Whether it waits on the user. */
  readonly waiting?: boolean;
  /** Whether a command is shown while the query is empty. */
  readonly suggested?: boolean;
}

export interface PaletteMatch<T extends PaletteItem> {
  readonly item: T;
  /** Where the query matched in `item.title`: sorted, non-overlapping, end exclusive. */
  readonly titleRanges: ReadonlyArray<readonly [start: number, end: number]>;
}

export interface PaletteSection<T extends PaletteItem> {
  readonly heading: "Recent" | "Commands" | "Threads" | "Tasks" | "Projects";
  readonly matches: ReadonlyArray<PaletteMatch<T>>;
}

const RECENT_CAP = 6;
const SECTION_CAPS: Record<PaletteKind, number> = {
  command: 6,
  thread: 12,
  task: 8,
  project: 5,
};
const SECTION_ORDER: ReadonlyArray<PaletteKind> = ["command", "thread", "task", "project"];
const SECTION_HEADINGS = {
  command: "Commands",
  thread: "Threads",
  task: "Tasks",
  project: "Projects",
} as const;

const TITLE_WEIGHT = 1;
const ROLE_WEIGHT = 0.8;
const KEYWORD_WEIGHT = 0.7;
const PROJECT_NAME_WEIGHT = 0.6;

const EXACT_TITLE_QUALITY = 1.5;
const CONTIGUOUS_QUERY_BONUS = 0.25;
const RECENCY_HALF_LIFE_DAYS = 14;
const RECENCY_WEIGHT = 0.1;
const MS_PER_DAY = 86_400_000;

interface WeightedField {
  readonly field: FoldedField;
  readonly weight: number;
}

/** What is computed from an item's text once, so repeated keystrokes do not fold it again. */
interface FoldedItem {
  readonly title: FoldedField;
  /** The folded title cut into tokens and joined by single spaces, to compare with the folded query. */
  readonly titleKey: string;
  readonly otherFields: ReadonlyArray<WeightedField>;
}

interface RankedMatch<T extends PaletteItem> {
  readonly item: T;
  /**
   * Where the query matched in the folded title, or `"whole"` when the title
   * is the query. Mapped to the original title only for the rows that are
   * shown (`buildMatch`), because most hits are cut by the section caps.
   */
  readonly foldedRanges: ReadonlyArray<readonly [number, number]> | "whole";
  readonly strength: number;
  /** The quality plus a small bonus for recency: it decides between matches of one strength. */
  readonly adjustedQuality: number;
}

const foldedItems = new WeakMap<PaletteItem, FoldedItem>();

function readFoldedItem(item: PaletteItem): FoldedItem {
  const cached = foldedItems.get(item);
  if (cached !== undefined) return cached;
  const title = foldField(item.title);
  const otherFields: Array<WeightedField> = [];
  if (item.role) otherFields.push({ field: foldField(item.role), weight: ROLE_WEIGHT });
  for (const keyword of item.keywords ?? []) {
    otherFields.push({ field: foldField(keyword), weight: KEYWORD_WEIGHT });
  }
  if (item.projectName) {
    otherFields.push({ field: foldField(item.projectName), weight: PROJECT_NAME_WEIGHT });
  }
  const folded = { title, titleKey: splitTokens(title.text).join(" "), otherFields };
  foldedItems.set(item, folded);
  return folded;
}

/** Maps a quality to its strength class: 3 for an exact title down to 0 for a loose match. */
function classifyStrength(quality: number): number {
  if (quality >= EXACT_TITLE_QUALITY) return 3;
  if (quality >= 0.7) return 2;
  if (quality >= 0.4) return 1;
  return 0;
}

/** Returns a number from 1 (touched just now) towards 0, halving every two weeks. */
function computeRecency(item: PaletteItem, now: number): number {
  const touchedAt = Math.max(item.openedAt ?? -Infinity, item.activityAt ?? -Infinity);
  if (touchedAt === -Infinity) return 0;
  const ageDays = Math.max(0, now - touchedAt) / MS_PER_DAY;
  return 2 ** (-ageDays / RECENCY_HALF_LIFE_DAYS);
}

/**
 * Matches one item against the query tokens. Returns null when some token
 * matches none of the item's fields. Title ranges only come from tokens whose
 * best field is the title, so a token that matched the role does not light up
 * stray letters of the title.
 */
function rankItem<T extends PaletteItem>(
  item: T,
  tokens: ReadonlyArray<string>,
  queryKey: string,
  now: number,
): RankedMatch<T> | null {
  const { title, titleKey, otherFields } = readFoldedItem(item);
  let quality: number;
  let foldedRanges: ReadonlyArray<readonly [number, number]> | "whole";

  if (titleKey === queryKey) {
    quality = EXACT_TITLE_QUALITY;
    foldedRanges = "whole";
  } else {
    const titleRanges: Array<readonly [number, number]> = [];
    let total = 0;
    for (const token of tokens) {
      const inTitle = matchToken(token, title);
      let best = inTitle === null ? 0 : inTitle.score * TITLE_WEIGHT;
      const titleIsBest = best > 0;
      for (const { field, weight } of otherFields) {
        const inField = matchToken(token, field);
        if (inField !== null) best = Math.max(best, inField.score * weight);
      }
      if (best === 0) return null;
      if (inTitle !== null && titleIsBest && inTitle.score * TITLE_WEIGHT >= best) {
        titleRanges.push(...inTitle.ranges);
      }
      total += best;
    }
    quality = total / tokens.length;
    // The phrase must start at a word of the title; the leading spaces make `includes` check that.
    if (tokens.length > 1 && ` ${titleKey}`.includes(` ${queryKey}`)) {
      quality += CONTIGUOUS_QUERY_BONUS;
    }
    foldedRanges = titleRanges;
  }

  return {
    item,
    foldedRanges,
    strength: classifyStrength(quality),
    adjustedQuality: quality + RECENCY_WEIGHT * computeRecency(item, now),
  };
}

function compareRankedMatches<T extends PaletteItem>(a: RankedMatch<T>, b: RankedMatch<T>): number {
  if (a.strength !== b.strength) return b.strength - a.strength;
  if (a.adjustedQuality !== b.adjustedQuality) return b.adjustedQuality - a.adjustedQuality;
  const aWaiting = a.item.waiting === true;
  if (aWaiting !== (b.item.waiting === true)) return aWaiting ? -1 : 1;
  return a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0;
}

/** Returns the match for a ranked item, with its title ranges in the original title. */
function buildMatch<T extends PaletteItem>(ranked: RankedMatch<T>): PaletteMatch<T> {
  const { item, foldedRanges } = ranked;
  if (foldedRanges === "whole") {
    return { item, titleRanges: item.title.length === 0 ? [] : [[0, item.title.length]] };
  }
  return { item, titleRanges: mapToOriginalRanges(readFoldedItem(item).title, foldedRanges) };
}

function toMatch<T extends PaletteItem>(item: T): PaletteMatch<T> {
  return { item, titleRanges: [] };
}

/** Lists up to six threads for an empty query: the most recently opened first, then the most recently active. */
function listRecentThreads<T extends PaletteItem>(items: ReadonlyArray<T>): ReadonlyArray<T> {
  const byKey = (a: T, b: T): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const threads = items.filter((item) => item.kind === "thread");
  const opened = threads
    .filter((item) => item.openedAt !== undefined)
    .toSorted((a, b) => b.openedAt! - a.openedAt! || byKey(a, b));
  const neverOpened = threads
    .filter((item) => item.openedAt === undefined)
    .toSorted((a, b) => (b.activityAt ?? 0) - (a.activityAt ?? 0) || byKey(a, b));
  return [...opened, ...neverOpened].slice(0, RECENT_CAP);
}

function buildSection<T extends PaletteItem>(
  heading: PaletteSection<T>["heading"],
  matches: ReadonlyArray<PaletteMatch<T>>,
): ReadonlyArray<PaletteSection<T>> {
  return matches.length === 0 ? [] : [{ heading, matches }];
}

function rankEmptyQuery<T extends PaletteItem>(
  items: ReadonlyArray<T>,
): ReadonlyArray<PaletteSection<T>> {
  return [
    ...buildSection("Recent", listRecentThreads(items).map(toMatch)),
    ...buildSection("Commands", items.filter((item) => item.suggested === true).map(toMatch)),
  ];
}

/**
 * Ranks items against the query and groups them into sections for display.
 *
 * - An empty query gives "Recent" threads and the suggested commands.
 * - A query starting with `>` matches commands only; `>` alone lists them all in input order.
 * - Otherwise every whitespace-separated token must match some field of an
 *   item. Sections are Commands, Threads, Tasks and Projects, capped. A
 *   section sits where its best match sits among all matches, so the first
 *   row of the first section is always the best match overall.
 *
 * `now` is the time the palette opened, so rows do not shift while it is open.
 * Runs on every keystroke: each item is folded once and scored in linear time.
 */
export function rankPaletteItems<T extends PaletteItem>(
  items: ReadonlyArray<T>,
  query: string,
  now: number,
): ReadonlyArray<PaletteSection<T>> {
  const trimmed = query.trim();
  if (trimmed === "") return rankEmptyQuery(items);

  const commandsOnly = trimmed.startsWith(">");
  const text = commandsOnly ? trimmed.slice(1).trim() : trimmed;
  const candidates = commandsOnly ? items.filter((item) => item.kind === "command") : items;
  if (text === "") return buildSection("Commands", candidates.map(toMatch));

  const tokens = splitTokens(foldField(text).text);
  if (tokens.length === 0) return [];
  const queryKey = tokens.join(" ");
  const ranked = new Map<PaletteKind, Array<RankedMatch<T>>>();
  for (const item of candidates) {
    const rankedItem = rankItem(item, tokens, queryKey, now);
    if (rankedItem === null) continue;
    const ofKind = ranked.get(item.kind);
    if (ofKind === undefined) ranked.set(item.kind, [rankedItem]);
    else ofKind.push(rankedItem);
  }

  // In commands-only mode the user asked for commands, so they are not cut short.
  const sections = SECTION_ORDER.flatMap((kind) => {
    const sorted = (ranked.get(kind) ?? []).toSorted(compareRankedMatches);
    if (sorted.length === 0) return [];
    const shown = commandsOnly ? sorted : sorted.slice(0, SECTION_CAPS[kind]);
    return [{ kind, best: sorted[0]!, matches: shown.map(buildMatch) }];
  });
  // A section sits where its best match would sit in one list of all matches.
  return sections
    .toSorted((a, b) => compareRankedMatches(a.best, b.best))
    .map(({ kind, matches }) => ({ heading: SECTION_HEADINGS[kind], matches }));
}
