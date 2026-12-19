/**
 * The desktop sidebar's rail: the tiles the user pinned along its left edge,
 * projects and Work pages, in the user's order (`ui.sidebar.rail`).
 */
import type { Project, RailPage, RailTile } from "@hercule/contract";
import type { GroupRow } from "./group-row";

/** The Inbox's tile, the one page the rail holds until the user changes it. */
const INBOX_TILE: RailTile = "page:inbox";

/** Returns the rail tile of the project `projectId`, `null` for the threads in no project. */
export const pickProjectRailTile = (projectId: string | null): RailTile =>
  projectId === null ? "project:none" : `project:${projectId}`;

/** Returns what the rail tile `tile` stands for: a project (`null` for no project) or a Work page. */
export const readRailTile = (
  tile: RailTile,
):
  | { readonly kind: "project"; readonly projectId: string | null }
  | { readonly kind: "page"; readonly page: RailPage } => {
  if (tile.startsWith("page:")) return { kind: "page", page: tile.slice(5) as RailPage };
  const projectId = tile.slice(8);
  return { kind: "project", projectId: projectId === "none" ? null : projectId };
};

/** How many of a project's rows are not marked Done, and how many wait on the user. */
export interface ProjectRowCounts {
  readonly live: number;
  readonly waiting: number;
}

/**
 * Returns the counts of each project's rows, keyed by the project's rail
 * tile (`pickProjectRailTile`), so the threads in no project count too. A
 * project with no row is not in it. A row waits on the user when its
 * attention tier is `waiting`.
 *
 * The result holds only plain values, so a caller can keep its identity
 * while the counts are unchanged, though the rows change on every push.
 */
export const countRowsByProject = (
  rows: readonly GroupRow[],
): Readonly<Record<string, ProjectRowCounts>> => {
  const counts: Record<string, { live: number; waiting: number }> = {};
  for (const row of rows) {
    const held = (counts[pickProjectRailTile(row.projectId)] ??= { live: 0, waiting: 0 });
    if (row.doneAt === null) held.live += 1;
    if (row.attention.tier === "waiting") held.waiting += 1;
  }
  return counts;
};

/**
 * Returns the rail's tiles, in order.
 *
 * - `saved` is `null` while the user never changed the rail: every project
 *   in `projects` with a row not marked Done in `counts`, in the order of
 *   `projects`, then the Inbox. A project that gets its first thread joins
 *   it, until the user changes the rail.
 * - Otherwise the saved tiles, but for the tile of a project that no
 *   longer exists, which goes away.
 */
export const decideRailTiles = (
  saved: readonly RailTile[] | null,
  projects: readonly Project[],
  counts: Readonly<Record<string, ProjectRowCounts>>,
): readonly RailTile[] => {
  if (saved === null) {
    return [
      ...projects
        .map((project) => pickProjectRailTile(project.id))
        .filter((tile) => (counts[tile]?.live ?? 0) > 0),
      INBOX_TILE,
    ];
  }
  const listed = new Set(projects.map((project) => pickProjectRailTile(project.id)));
  return saved.filter(
    (tile) => tile.startsWith("page:") || tile === "project:none" || listed.has(tile),
  );
};

/** Returns `tiles` with `tile` added at the end, or taken out when it is there. */
export const toggleRailTile = (tiles: readonly RailTile[], tile: RailTile): readonly RailTile[] =>
  tiles.includes(tile) ? tiles.filter((each) => each !== tile) : [...tiles, tile];

/**
 * Returns `tiles` with the tile `from` moved to where the tile `onto` is, the
 * tiles between them moving one place towards `from`'s old place, as a drag
 * and drop moves it. Returns `tiles` itself when either is not in it, or both
 * are the same tile.
 */
export const moveRailTile = (
  tiles: readonly RailTile[],
  from: RailTile,
  onto: RailTile,
): readonly RailTile[] => {
  const fromIndex = tiles.indexOf(from);
  const ontoIndex = tiles.indexOf(onto);
  if (fromIndex === -1 || ontoIndex === -1 || fromIndex === ontoIndex) return tiles;
  const moved = tiles.filter((_, index) => index !== fromIndex);
  moved.splice(ontoIndex, 0, tiles[fromIndex]!);
  return moved;
};

/**
 * Returns what a project's rail tile shows for `name`: the first letter of
 * its first two words, split at spaces and hyphens, in capitals. "web-shop
 * api" is "WS", "Payments" is "P".
 */
export const abbreviateProjectName = (name: string): string =>
  name
    .split(/[-\s]+/u)
    .filter((word) => word !== "")
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join("");
