/**
 * PROTOTYPE, throwaway: never merge. The sidebar specimen's world with three
 * more projects and eleven more threads, so a filter has something to cut.
 * Invented data.
 */
import type { OpenRequest, Session } from "@hercule/contract";
import { buildProject } from "@hercule/client-core/threads/testing";
import {
  buildSpecimenSession,
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  GPT,
  SPECIMEN_RECORDS,
  type SpecimenModel,
} from "../sidebar-fixture";
import type { SidebarRecords } from "../shell-page";

const approval = (id: string, command: string): OpenRequest => ({
  requestId: `rq-${id}`,
  itemId: `it-${id}`,
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command },
});

const thread = (
  id: string,
  title: string,
  projectId: string | null,
  status: Session["status"],
  minutesAgo: number,
  model: SpecimenModel = CLAUDE_SONNET,
  openRequests: OpenRequest[] = [],
): Session =>
  buildSpecimenSession({ id, title, projectId, status, minutesAgo, model, openRequests });

const EXTRA_THREADS: readonly Session[] = [
  thread("s-pf-1", "Sidebar: filter by project", "p-hercule", "busy", 3, CLAUDE_OPUS),
  thread("s-pf-2", "Flaky socket test on Bun 1.4", "p-hercule", "idle", 14, CLAUDE_OPUS),
  thread("s-pf-3", "Inbox: Slack direct messages", "p-hercule", "busy", 22, CLAUDE_OPUS, [
    approval("pf-3", "pnpm test:node apps/controller"),
  ]),
  thread("s-pf-4", "Upgrade Effect to 4.0.8", "p-hercule", "idle", 140, CLAUDE_SONNET),
  thread("s-pf-5", "Compose: voice note button", "p-android", "busy", 6, GPT),
  thread("s-pf-6", "Goldens for the dark theme", "p-android", "idle", 48, GPT),
  thread("s-pf-7", "Release notes for 0.9", "p-docs", "idle", 95, CLAUDE_SONNET),
  thread("s-pf-8", "Fix broken anchors in the API guide", "p-docs", "busy", 31, CLAUDE_SONNET),
  thread("s-pf-9", "Chargeback webhook retries", "p-payments-api", "busy", 17, GPT, [
    approval("pf-9", "stripe trigger charge.dispute.created"),
  ]),
  thread("s-pf-10", "Product images on a CDN", "p-webshop", "idle", 210, CLAUDE_SONNET),
  thread("s-pf-11", "What is eating my disk?", null, "idle", 66, CLAUDE_SONNET),
];

export const PROTOTYPE_RECORDS: SidebarRecords = {
  ...SPECIMEN_RECORDS,
  projects: [
    ...SPECIMEN_RECORDS.projects,
    buildProject("p-hercule", "hercule"),
    buildProject("p-android", "android-app"),
    buildProject("p-docs", "docs-site"),
  ],
  threads: [...SPECIMEN_RECORDS.threads, ...EXTRA_THREADS],
};
