/**
 * The Fix thread with artifacts in its replies (spec 17 §Artifacts): a chart
 * that may send to the thread, the user's message sent from it, a page that
 * fails, and one still being read; with a page of another thread of the
 * workspace, for the side pane's browser.
 */
import {
  formatArtifactContext,
  type ArtifactRevisionSummary,
  type ArtifactSummary,
  type ArtifactWithRevision,
} from "@hercule/contract";
import type { ThreadScreenRecords } from "./shell-page";
import { CLAUDE_OPUS, FIX_THREAD_ID, MIGRATE_THREAD_ID, SPECIMEN_NOW } from "./sidebar-fixture";
import { buildTranscript, FIX_SESSION, runItem, type TranscriptStep } from "./thread-fixture";

const CHART_ID = "01a0ec64-7b00-7000-8000-000000000001";
const BROKEN_ID = "01a0ec64-7b00-7000-8000-000000000002";
const READING_ID = "01a0ec64-7b00-7000-8000-000000000003";
const OTHER_ID = "01a0ec64-7b00-7000-8000-000000000004";

/** A chart in the frame's own classes and series colours, with two buttons that send. */
const CHART_HTML = `<h2>3-D Secure checkouts, last 7 days</h2>
<p class="sub">EU cards · before and after the fix</p>
<style>
  .bars { display: flex; align-items: flex-end; gap: 6px; height: 72px; border-bottom: 1px solid var(--line); }
  .bars div { flex: 1; border-radius: 3px 3px 0 0; }
</style>
<div class="bars">
  <div style="height:42%;background:var(--series-2)"></div><div style="height:48%;background:var(--series-2)"></div>
  <div style="height:39%;background:var(--series-2)"></div><div style="height:88%;background:var(--series-1)"></div>
  <div style="height:94%;background:var(--series-1)"></div><div style="height:91%;background:var(--series-1)"></div>
  <div style="height:97%;background:var(--series-1)"></div>
</div>
<p style="margin:12px 0 0"><button class="primary" onclick="hercule.send('Break it down by card brand')">By card brand</button> <button onclick="hercule.send('Show the declines')">Declines</button></p>`;

/**
 * A page that fails as one reading data it was put without does. It raises the error event
 * itself, which the frame reports as it reports a thrown error, because the capture fails on
 * any uncaught exception.
 */
const BROKEN_HTML = `<h2>Declines by bank</h2>
<script>
  dispatchEvent(new ErrorEvent("error", { message: "TypeError: Cannot read properties of null (reading 'rows')", lineno: 3 }));
</script>`;

const actor = `session:${FIX_THREAD_ID}`;

/** Returns revision `revision` of a page, put `minutesAgo` minutes ago. */
const buildRevision = (
  revision: number,
  title: string,
  takesInput: boolean,
  minutesAgo: number,
  note?: string,
): ArtifactRevisionSummary => ({
  revision,
  title,
  takesInput,
  ...(note === undefined ? {} : { note }),
  hasData: false,
  at: new Date(SPECIMEN_NOW - minutesAgo * 60_000).toISOString(),
  actor,
});

/** Returns the artifact `id` of `sessionId`, read at its newest of `revisions`, which hold `html`. */
const buildArtifact = (
  id: string,
  sessionId: string,
  revisions: readonly ArtifactRevisionSummary[],
  html: string,
): ArtifactWithRevision => ({
  id,
  sessionId,
  kind: "html",
  createdAt: revisions.at(-1)!.at,
  createdBy: `session:${sessionId}`,
  revisions,
  revision: { ...revisions[0]!, html, data: null },
});

const CHART = buildArtifact(
  CHART_ID,
  FIX_THREAD_ID,
  [
    buildRevision(2, "3-D Secure checkouts", true, 6, "Split before and after the fix"),
    buildRevision(1, "3-D Secure checkouts", true, 9),
  ],
  CHART_HTML,
);
const BROKEN = buildArtifact(
  BROKEN_ID,
  FIX_THREAD_ID,
  [buildRevision(1, "Declines by bank", false, 4)],
  BROKEN_HTML,
);
const OTHER = buildArtifact(
  OTHER_ID,
  MIGRATE_THREAD_ID,
  [buildRevision(3, "Migration progress by table", false, 95)],
  "<h2>Migration progress by table</h2>",
);

const summarize = ({
  id,
  sessionId,
  kind,
  createdAt,
  createdBy,
  revisions,
}: ArtifactWithRevision) =>
  ({ id, sessionId, kind, createdAt, createdBy, newest: revisions[0]! }) satisfies ArtifactSummary;

/** The thread's turn, from 09:02: the ask, the chart, a message sent from it, then two more pages. */
const STEPS: ReadonlyArray<TranscriptStep> = [
  [0, { _tag: "turn.started", turnId: "turn-1", model: CLAUDE_OPUS.slug }],
  ...runItem([0, 0], "it-ask", "user_message", {
    text: "How many EU checkouts hit 3-D Secure this week, and did the fix help?",
  }),
  ...runItem(
    [60, 62],
    "it-chart",
    "assistant_message",
    undefined,
    `Here is the week, with the fix deployed on day 4:\n\n![3-D Secure checkouts](artifact:${CHART_ID}@2)`,
  ),
  ...runItem([120, 120], "it-from-chart", "user_message", {
    text: `Show the declines\n\n${formatArtifactContext({ artifactId: CHART_ID, revision: 2, title: "3-D Secure checkouts" })}`,
  }),
  ...runItem(
    [180, 182],
    "it-declines",
    "assistant_message",
    undefined,
    `The declines, by bank:\n\n![Declines by bank](artifact:${BROKEN_ID}@1)\n\n![Declines by card brand](artifact:${READING_ID}@1)`,
  ),
];

/** The Fix thread with its artifacts, for the artifacts specimen. */
export const FIX_THREAD_WITH_ARTIFACTS: ThreadScreenRecords = {
  session: { ...FIX_SESSION, status: "idle", openRequests: [] },
  transcript: buildTranscript(STEPS),
  queuedInputs: [],
  artifacts: {
    shown: [CHART, BROKEN, OTHER],
    reading: [{ artifactId: READING_ID, revision: 1 }],
    own: [summarize(BROKEN), summarize(CHART)],
    workspace: [summarize(BROKEN), summarize(CHART), summarize(OTHER)],
  },
};
