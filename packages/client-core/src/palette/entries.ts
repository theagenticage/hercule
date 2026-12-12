import type { Project, Session } from "@hercule/contract";
import { pickProjectTone, type ProjectTone } from "../threads/tone";
import type { PaletteItem } from "./rank";

/** A Thread as the palette finds it: by its title, its role and its project's name. */
export interface PaletteThreadItem extends PaletteItem {
  readonly kind: "thread";
  readonly sessionId: string;
  /** When the thread was last active, as the controller wrote it. */
  readonly lastActivityAt: string;
}

/** A project, found by its name, with the hue of its dot. */
export interface PaletteProjectItem extends PaletteItem {
  readonly kind: "project";
  readonly projectId: string;
  readonly tone: ProjectTone;
}

/**
 * Returns the palette's items for the Threads among `sessions` that are not
 * archived, then for `projects`, as `rankPaletteItems` takes them. A thread
 * whose project is not in `projects` is found without a project name.
 */
export const buildPaletteThreadAndProjectItems = (
  sessions: readonly Session[],
  projects: readonly Project[],
): Array<PaletteThreadItem | PaletteProjectItem> => {
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  return [
    ...sessions
      .filter((session) => session.kind === "thread" && session.archived === undefined)
      .map((session): PaletteThreadItem => ({
        key: `thread:${session.id}`,
        kind: "thread",
        sessionId: session.id,
        title: session.title,
        role: session.role,
        projectName:
          session.projectId === null ? null : (projectNames.get(session.projectId) ?? null),
        activityAt: Date.parse(session.lastActivityAt),
        lastActivityAt: session.lastActivityAt,
      })),
    ...projects.map((project): PaletteProjectItem => ({
      key: `project:${project.id}`,
      kind: "project",
      projectId: project.id,
      title: project.name,
      tone: pickProjectTone(project.id, projects),
    })),
  ];
};
