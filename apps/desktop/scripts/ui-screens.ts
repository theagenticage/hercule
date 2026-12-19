/**
 * The fixed list of desktop screens `pnpm capture:ui` captures, and the
 * variants of each: theme, scale and glass. Each screen is a specimen page
 * (src/renderer/specimens) that draws the app's own components from fixtures.
 *
 * Runs on plain Node by stripping types, so it uses only syntax that
 * stripping can erase: no enums, namespaces or parameter properties.
 */
import { NIGHT_THEMES } from "../src/ipc/appearance.ts";
import { ALL_THEMES } from "../src/renderer/specimens/sheet-themes.ts";

/** One screen of the app, as a specimen page draws it. */
export interface UiScreen {
  /** The name the screen's captures carry, such as `thread-long`. */
  readonly name: string;
  /** The specimen page, relative to the specimens' address, with the screen's own query. */
  readonly path: string;
  /**
   * A CSS selector of content that is visible once the screen has rendered.
   * Meaningful content, not `#root`, which exists before React draws anything.
   */
  readonly contentSelector: string;
  /**
   * The parts of the screen that WCAG 1.4.11 asks to stand out, as CSS
   * selectors of the elements themselves: a `boundary` is the edge of a
   * control (an input, a select, the composer, a segmented control), and a
   * `mark` is a symbol that carries meaning (a state dot, a check mark, an icon).
   * A mark's selector points at the mark, not at a row that holds a label,
   * because the whole box of the element is measured. Every selector must
   * match something visible on the screen.
   */
  readonly nonTextParts: ReadonlyArray<NonTextPart>;
  /**
   * How many text samples the screen draws in a fixed size on purpose, whose
   * font sizes the type metrics leave out: 4 on Settings > Appearance, which
   * shows an "Aa" at each Text size step, and none (the default) on every
   * other screen. The measurement fails when the page has another number, so
   * the exception cannot move to other text or stop applying unnoticed.
   */
  readonly fixedSizeSamples?: number;
  /**
   * Whether the page is captured with the system's Reduce motion on, which
   * the other screens do not need. A screen with a working face needs it:
   * the face's paws tap by a CSS animation that only the Reduce motion media
   * query stops, and Chromium rasterises the paws' SVG a few pixels
   * differently from run to run once it has been animated, even though the
   * screenshot cancels the animation first.
   */
  readonly reducedMotion?: true;
}

/** One part of a screen whose contrast with its surroundings is measured. See `UiScreen.nonTextParts`. */
export interface NonTextPart {
  readonly selector: string;
  readonly kind: "boundary" | "mark";
}

/** The selector of the composer's card, the main input of a thread: its edge is measured as `nonText.composerBoundary`. */
export const COMPOSER_SELECTOR = ".composer-card";

/** The glass levels captured: the default of 40 %, and 0 % (Reduce transparency). */
export const GLASS_PERCENTS = [40, 0] as const;

/** The device pixel ratios captured: 1x is the main capture, 2x is a Retina display. */
export const SCALES = [1, 2] as const;

/** The size of the window in CSS pixels, as in the Electron captures. */
export const WINDOW_SIZE = { width: 1440, height: 900 } as const;

/** One capture to take: a screen in a theme, at a scale, with a glass level. */
export interface UiVariant {
  readonly screen: UiScreen;
  readonly theme: string;
  readonly scale: (typeof SCALES)[number];
  readonly glassPercent: (typeof GLASS_PERCENTS)[number];
}

/** Every screen `capture:ui` captures, in the order of the contact sheets' rows. */
export const UI_SCREENS: ReadonlyArray<UiScreen> = [
  {
    name: "sidebar",
    path: "sidebar.html",
    contentSelector: "aside.side a.side-row",
    nonTextParts: [
      { selector: "aside.side .rail-tile--icon svg", kind: "mark" },
      { selector: "aside.side .icon-btn svg", kind: "mark" },
    ],
  },
  {
    name: "thread",
    path: "thread.html",
    contentSelector: 'section.transcript[aria-label="Transcript"] .tx > *',
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: "header.top .icon-btn svg", kind: "mark" },
      { selector: ".composer-row .icon-btn svg", kind: "mark" },
      { selector: ".thread-tabs .mark", kind: "mark" },
      { selector: ".waiting-note .mark", kind: "mark" },
      { selector: "aside.side .side-dot", kind: "mark" },
    ],
  },
  {
    name: "thread-long",
    path: "thread.html?state=long",
    contentSelector: 'section.transcript[aria-label="Transcript"] .tx > *',
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: "header.top .icon-btn svg", kind: "mark" },
      { selector: ".composer-row .icon-btn svg", kind: "mark" },
      { selector: ".thread-tabs .mark", kind: "mark" },
    ],
  },
  {
    name: "thread-question",
    path: "thread.html?state=question",
    contentSelector: 'section.transcript[aria-label="Transcript"] .tx > *',
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: "header.top .icon-btn svg", kind: "mark" },
      { selector: ".composer-row .icon-btn svg", kind: "mark" },
      { selector: ".dock-choice", kind: "boundary" },
    ],
  },
  // The thread's split with the side pane open on the Subagents surface, as the tally pill opens it.
  {
    name: "thread-pane-subagents",
    path: "thread-pane.html",
    contentSelector: ".side-pane .subagent-row",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".tally-pill .mark", kind: "mark" },
      { selector: ".side-pane-tab svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The side pane opened from the dock pill with no tab: "Open a surface".
  {
    name: "thread-pane-chooser",
    path: "thread-pane.html?state=chooser",
    contentSelector: ".side-pane-chooser button",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".side-pane-chooser svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The side pane on Subagents, maximized over the whole main area.
  {
    name: "thread-pane-maximized",
    path: "thread-pane.html?state=maximized",
    contentSelector: ".side-pane.is-maximized .subagent-row",
    nonTextParts: [
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".side-pane-head .icon-btn svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The side pane on the Changes surface of the thread's workspace: the branch's files, stacked.
  {
    name: "thread-changes",
    path: "thread-changes.html",
    contentSelector: ".changes-file diffs-container",
    nonTextParts: [
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".changes-layout", kind: "boundary" },
      { selector: ".changes-mark", kind: "mark" },
      { selector: ".changes-viewed .choice-box input", kind: "boundary" },
    ],
    reducedMotion: true,
  },
  // Artifacts in the thread's replies, in the real frame: a chart that may send, the message
  // sent from it, a page that failed with its error, and one still being read.
  {
    name: "thread-artifacts",
    path: "thread-artifacts.html",
    contentSelector: ".artifact-frame > iframe",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".artifact-head .icon-btn svg", kind: "mark" },
      { selector: ".artifact-can-send svg", kind: "mark" },
      { selector: ".artifact-error svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The chart opened in the side pane, with its title's browser open.
  {
    name: "thread-artifacts-pane",
    path: "thread-artifacts.html?state=pane",
    contentSelector: ".side-pane .artifacts-row",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".artifacts-browser > .field", kind: "boundary" },
    ],
    reducedMotion: true,
  },
  // The same files side by side, as the toolbar's Split saves it.
  {
    name: "thread-changes-split",
    path: "thread-changes.html?state=split",
    contentSelector: ".changes-file diffs-container",
    nonTextParts: [
      { selector: ".changes-layout", kind: "boundary" },
      { selector: ".changes-mark", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The thread's Review Comments: a finding, an outdated comment, the composer's chips, a
  // queued message's comment, the sent review unfolded, and the gutter's "+" on a hovered line.
  {
    name: "thread-changes-comments",
    path: "thread-changes.html?state=comments",
    contentSelector: ".changes-comment",
    nonTextParts: [
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".changes-layout", kind: "boundary" },
      { selector: ".changes-mark", kind: "mark" },
      { selector: ".review-chip-x", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // A comment being written under the line whose "+" was pressed.
  {
    name: "thread-changes-draft",
    path: "thread-changes.html?state=draft",
    contentSelector: ".changes-comment",
    nonTextParts: [
      { selector: ".changes-layout", kind: "boundary" },
      { selector: ".changes-mark", kind: "mark" },
      { selector: ".changes-form-field", kind: "boundary" },
    ],
    reducedMotion: true,
  },
  // The Changes surface while the workspace's runner is offline: it says why it reads nothing.
  {
    name: "thread-changes-offline",
    path: "thread-changes.html?state=offline",
    contentSelector: ".changes-notice",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".changes-layout", kind: "boundary" },
    ],
    reducedMotion: true,
  },
  // A branch with no change against its base yet.
  {
    name: "thread-changes-empty",
    path: "thread-changes.html?state=empty",
    contentSelector: ".changes-notice",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".changes-layout", kind: "boundary" },
    ],
    reducedMotion: true,
  },
  // The branch's pull request's open review threads, overlaid on the Changes surface's margin.
  {
    name: "thread-changes-pull-request",
    path: "thread-changes.html?state=pull-request",
    contentSelector: ".changes-thread",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".changes-layout", kind: "boundary" },
      { selector: ".changes-mark", kind: "mark" },
      { selector: ".changes-thread-count svg", kind: "mark" },
      { selector: ".review-chip-x", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // A pull request in the Entity surface's Review mode: compact Checks, the Review Threads, and
  // its files with the thread in the next message shown in the margin.
  {
    name: "thread-entity-review",
    path: "thread-entity.html",
    contentSelector: ".entity [data-thread-row]",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".entity-status svg", kind: "mark" },
      { selector: ".entity-check-dot", kind: "mark" },
      { selector: ".changes-layout", kind: "boundary" },
      { selector: ".changes-mark", kind: "mark" },
      { selector: ".entity-thread-author svg", kind: "mark" },
      { selector: ".changes-thread-author svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // A Sentry error in Reference mode: its head, then its source's blocks.
  {
    name: "thread-entity-reference",
    path: "thread-entity.html?state=reference",
    contentSelector: ".entity .bks",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".entity-status svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The same error while its source asks Hercule to wait: the head, and how long.
  {
    name: "thread-entity-rate-limited",
    path: "thread-entity.html?state=rate-limited",
    contentSelector: ".entity .changes-notice",
    nonTextParts: [
      { selector: ".side-pane-tab svg", kind: "mark" },
      { selector: ".entity-status svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The Thread Card inline beside the transcript, on a Task, with Linked unfolded.
  {
    name: "thread-card-inline",
    path: "thread-card.html",
    contentSelector: ".thread-card .thread-card-row",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".thread-card svg", kind: "mark" },
      { selector: ".agent-line-pip", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The hover card of an agent row (#1458), opened by the keyboard on the review thread's row.
  {
    name: "thread-card-agent",
    path: "thread-card.html?state=agent-card",
    contentSelector: ".agent-card:popover-open .agent-card-summary",
    nonTextParts: [
      { selector: ".thread-card svg", kind: "mark" },
      { selector: ".agent-card-mark svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The Thread Card floating over the chat while the side pane is open.
  {
    name: "thread-card-floating",
    path: "thread-card.html?state=floating",
    contentSelector: ".thread-card--floating .thread-card-row",
    nonTextParts: [
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".thread-card svg", kind: "mark" },
      { selector: ".agent-line-pip", kind: "mark" },
      { selector: ".side-pane-chooser svg", kind: "mark" },
    ],
    reducedMotion: true,
  },
  // The Thread Card of a Task that links nothing yet: no pull request.
  {
    name: "thread-card-no-entities",
    path: "thread-card.html?state=no-entities",
    contentSelector: ".thread-card .thread-card-row",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".header-end .icon-btn svg", kind: "mark" },
      { selector: ".thread-card svg", kind: "mark" },
      { selector: ".agent-line-pip", kind: "mark" },
    ],
    reducedMotion: true,
  },
  {
    name: "draft",
    path: "draft.html",
    contentSelector: ".hello .column > *",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: "header.top .icon-btn svg", kind: "mark" },
      { selector: ".composer-row .icon-btn svg", kind: "mark" },
    ],
  },
  {
    name: "conversation",
    path: "conversation.html",
    contentSelector: 'section.transcript[aria-label="Conversation"] .atx > *',
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".composer-row .icon-btn svg", kind: "mark" },
    ],
  },
  {
    name: "workflows",
    path: "workflows.html",
    contentSelector: 'nav[aria-label="Workflows"] .virtual-list-items > *',
    nonTextParts: [
      { selector: "label.find", kind: "boundary" },
      { selector: ".table-mark .mark", kind: "mark" },
    ],
  },
  {
    name: "run",
    path: "run.html",
    contentSelector: "section.run-page h1.run-state",
    nonTextParts: [
      { selector: ".tab-tools .seg", kind: "boundary" },
      { selector: "button.node", kind: "boundary" },
      { selector: ".run-state .mark", kind: "mark" },
      { selector: ".node-mark .mark", kind: "mark" },
      { selector: ".zoom .icon-btn svg", kind: "mark" },
    ],
  },
  // A finished run whose workspace cleanup was refused: the Workspace row's long note wraps, and
  // Delete workspace… after it stays whole, in view and with room for its focus ring.
  {
    name: "run-cleanup-refused",
    path: "run.html?state=cleanup-refused",
    contentSelector: "section.run-page h1.run-state",
    nonTextParts: [
      { selector: ".tab-tools .seg", kind: "boundary" },
      { selector: "button.node", kind: "boundary" },
      { selector: ".run-state .mark", kind: "mark" },
    ],
  },
  {
    name: "discussions",
    path: "discussions.html",
    contentSelector: 'nav[aria-label="Discussion list"] .virtual-list-items > *',
    nonTextParts: [{ selector: ".kind-mark svg", kind: "mark" }],
  },
  {
    name: "wiki",
    path: "wiki.html",
    contentSelector: 'nav[aria-label="Wiki page list"] .virtual-list-items > *',
    nonTextParts: [],
  },
  {
    name: "notifications",
    path: "notifications.html",
    contentSelector: ".notif-col > .notif-sec",
    nonTextParts: [{ selector: ".notif-mark .mark", kind: "mark" }],
  },
  {
    name: "notifications-empty",
    path: "notifications.html?state=empty",
    contentSelector: ".notif-col > .notif-empty",
    nonTextParts: [],
  },
  {
    name: "fleet",
    path: "fleet.html",
    contentSelector: ".fleet-grid .fleet-card",
    nonTextParts: [
      { selector: ".fleet-sec-h .seg", kind: "boundary" },
      { selector: ".fleet-dot", kind: "mark" },
      // The sessions bar's full running segments and its waiting ones. A free segment is a track,
      // drawn at 1.5:1 on purpose, so it is not a mark.
      { selector: ".fleet-sessions i.is-run", kind: "mark" },
      { selector: ".fleet-sessions i.is-wait", kind: "mark" },
      { selector: ".fleet-meter i", kind: "mark" },
      // The red dot after the name of the machine with a Runner Problem, and the one on the
      // sidebar's Fleet row.
      { selector: ".fleet-open > .dot", kind: "mark" },
      { selector: ".nav-row .dot", kind: "mark" },
    ],
  },
  {
    name: "fleet-list",
    path: "fleet.html?view=list",
    contentSelector: ".fleet-list .fleet-row",
    nonTextParts: [
      { selector: ".fleet-open > .dot", kind: "mark" },
      { selector: ".nav-row .dot", kind: "mark" },
    ],
  },
  {
    name: "machine",
    path: "fleet.html?machine=atlas",
    contentSelector: ".machine-page .running-here-row",
    nonTextParts: [
      // Only what sits above the fold of the 1440 x 900 window counts: the head, the
      // instruments and Running here, whose first rows fill the rest of the window.
      // Software, Recent and Settings (the buttons, the number field, the toggles)
      // start below it.
      { selector: ".running-here-view .seg", kind: "boundary" },
      { selector: ".machine-page-head .fleet-dot", kind: "mark" },
      // The graphs are not listed: a `mark` passes by covering as many
      // contrasting pixels as its box's width plus height, which a 1.5px line
      // across a graph cannot do (three of the four lines and the waiting band
      // fail it).
    ],
  },
  // The page of the controller's own machine after its runner stopped: the exit's block, which takes
  // the offline banner's place, and the two folders it could not remove, one with a command to copy
  // and one to remove by hand.
  {
    name: "machine-problems",
    path: "fleet.html?machine=beelink&stopped",
    contentSelector: ".machine-page-problems",
    nonTextParts: [],
  },
  {
    name: "work",
    path: "work.html",
    contentSelector: ".board-lanes .desk-card",
    nonTextParts: [],
  },
  {
    name: "work-details",
    path: "work.html?details",
    contentSelector: ".opening-sheet .task-pane-title",
    nonTextParts: [],
  },
  {
    name: "work-initiatives",
    path: "work.html?initiatives",
    contentSelector: ".initiative-block .initiative-row",
    nonTextParts: [
      // Only the open beads, which are filled with the Initiative's colour: a landed ring is too
      // thin for the mark rule, a blocked ring is faint on purpose, and the marigold of a question
      // is light on the light themes.
      { selector: '.initiative-bead[data-kind="open"]', kind: "mark" },
    ],
  },
  {
    name: "inbox",
    path: "inbox.html",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  {
    name: "inbox-selection",
    path: "inbox.html?state=selection",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  // The pane in the states the default capture does not show: a Sentry issue's blocks, the pane at its
  // narrowest, a reply box with words in it, and a thing someone has. The held answer is left out: its
  // undo line is gone in 8 seconds, and the page changes under the metrics' probes while it waits.
  {
    name: "inbox-sentry",
    path: "inbox.html?state=sentry",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  {
    name: "inbox-narrow",
    path: "inbox.html?state=narrow",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  {
    name: "inbox-reply",
    path: "inbox.html?state=reply",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  {
    name: "inbox-task",
    path: "inbox.html?state=task",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  // The rail's Browse in a world with real-length names: long repository names, two accounts, a Linear source.
  {
    name: "inbox-browse",
    path: "inbox.html?state=browse",
    contentSelector: ".ib-row",
    nonTextParts: [],
  },
  {
    name: "inbox-dialog",
    path: "inbox.html?state=dialog",
    contentSelector: ".thread-dialog .composer-card",
    nonTextParts: [],
  },
  // The started thread: the message's words, the things as live cards, and "Context sent with it" folded, then opened.
  {
    name: "inbox-dialog-started",
    path: "inbox.html?state=dialog-started",
    contentSelector: ".thread-dialog .msg-card",
    nonTextParts: [],
    reducedMotion: true,
  },
  {
    name: "inbox-dialog-context",
    path: "inbox.html?state=dialog-context",
    contentSelector: ".thread-dialog .msg-ctx-body",
    nonTextParts: [],
    reducedMotion: true,
  },
  {
    name: "settings-appearance",
    path: "settings-appearance.html",
    contentSelector: ".set-body .set-sec",
    nonTextParts: [
      { selector: ".tp-art", kind: "boundary" },
      { selector: ".field--select", kind: "boundary" },
      { selector: ".toggle", kind: "boundary" },
      { selector: ".gd-pill .mark", kind: "mark" },
      { selector: ".side-sec .dot", kind: "mark" },
    ],
    fixedSizeSamples: 4,
  },
  // Settings > Thread card: a switch per kind each plugin declares, then Hercule's two.
  {
    name: "settings-thread-card",
    path: "settings-thread-card.html",
    contentSelector: ".set-body .set-sec",
    nonTextParts: [
      { selector: ".toggle", kind: "boundary" },
      { selector: ".set-sec h2 .br", kind: "mark" },
      { selector: ".side-sec .dot", kind: "mark" },
    ],
  },
  // Settings > Skills: the list, a new skill's proposal, a proposal that
  // includes third-party content on an existing skill, and a skill after its
  // proposal was applied.
  {
    name: "settings-skills",
    path: "settings-skills.html",
    contentSelector: ".skill-list .skill-row",
    nonTextParts: [{ selector: ".skill-row .profile-mark svg", kind: "mark" }],
  },
  {
    name: "settings-skills-proposed",
    path: "settings-skills.html?state=proposed",
    contentSelector: ".skill-record .skill-band",
    nonTextParts: [{ selector: ".skill-changes-head svg", kind: "mark" }],
  },
  {
    name: "settings-skills-tainted",
    path: "settings-skills.html?state=tainted",
    contentSelector: ".skill-record .skill-band",
    nonTextParts: [{ selector: ".skill-changes-head svg", kind: "mark" }],
  },
  {
    name: "settings-skills-applied",
    path: "settings-skills.html?state=applied",
    contentSelector: ".skill-record .skill-rev",
    nonTextParts: [],
  },
  // Settings > MCP servers: the list with a server in each state, a server that needs sign-in, a
  // server's Projects section with its refusal open, and the picker of the default list; then a
  // server's page while it is checking, switched off, unreachable and in error, the list with no
  // Connection that offers a server, and the list when the read of the servers fails.
  {
    name: "settings-mcp-servers",
    path: "settings-mcp-servers.html",
    contentSelector: ".mcp-list .mcp-row",
    nonTextParts: [
      { selector: ".mcp-row .toggle", kind: "boundary" },
      { selector: ".mcp-row .profile-mark svg", kind: "mark" },
      { selector: ".mcp-status--fail .dot", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-server",
    path: "settings-mcp-servers.html?state=page",
    contentSelector: ".mcp-record .mcp-band",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-server-projects",
    path: "settings-mcp-servers.html?state=projects",
    contentSelector: ".mcp-proj-row .mcp-clash",
    nonTextParts: [{ selector: ".mcp-proj-row .choice-box", kind: "boundary" }],
  },
  {
    name: "settings-mcp-picker",
    path: "settings-mcp-servers.html?state=picker",
    contentSelector: "dialog.mcp-picker .mcp-pick-row",
    nonTextParts: [
      { selector: ".mcp-pick-row .choice-box", kind: "boundary" },
      { selector: ".mcp-pick-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-server-checking",
    path: "settings-mcp-servers.html?state=checking",
    contentSelector: ".mcp-record .mcp-band",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-server-off",
    path: "settings-mcp-servers.html?state=off",
    contentSelector: ".mcp-record .mcp-band",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-server-unreachable",
    path: "settings-mcp-servers.html?state=unreachable",
    contentSelector: ".mcp-record .mcp-band",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-server-error",
    path: "settings-mcp-servers.html?state=error",
    contentSelector: ".mcp-record .mcp-band",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-servers-empty",
    path: "settings-mcp-servers.html?state=empty",
    contentSelector: ".mcp-group .set-empty",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-servers-failed",
    path: "settings-mcp-servers.html?state=failed",
    contentSelector: ".render-failure-headline",
    nonTextParts: [],
  },
  // Servers added by URL: the list with its group, the Add by URL dialog at its token step, the dialog's
  // refusal of an address added before, the Replace dialog, and the page of a server that needs sign-in.
  {
    name: "settings-mcp-urls",
    path: "settings-mcp-servers.html?state=urls",
    contentSelector: '.mcp-group[aria-label="Added by URL"] .mcp-row',
    nonTextParts: [
      { selector: ".mcp-row .toggle", kind: "boundary" },
      { selector: ".mcp-row .profile-mark svg", kind: "mark" },
      { selector: ".mcp-status--fail .dot", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-add-token",
    path: "settings-mcp-servers.html?state=add-token",
    contentSelector: 'dialog.url-dialog input[type="password"]',
    nonTextParts: [],
  },
  {
    name: "settings-mcp-add-duplicate",
    path: "settings-mcp-servers.html?state=add-duplicate",
    contentSelector: "dialog.url-dialog .warn",
    nonTextParts: [{ selector: "dialog.url-dialog .warn svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-replace",
    path: "settings-mcp-servers.html?state=replace",
    contentSelector: "dialog.confirm-dialog .url-replace",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-sign-in-waiting",
    path: "settings-mcp-servers.html?state=sign-in-waiting",
    contentSelector: "dialog.url-dialog .hx-row",
    nonTextParts: [{ selector: "dialog.url-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-refused",
    path: "settings-mcp-servers.html?state=sign-in-refused",
    contentSelector: 'dialog.url-dialog [role="alert"]',
    nonTextParts: [],
  },
  {
    name: "settings-mcp-url-page",
    path: "settings-mcp-servers.html?state=url-page",
    contentSelector: ".mcp-record .mcp-band",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  // The other steps of the dialogs that write a server added by URL, and the pages and rows that open them.
  {
    name: "settings-mcp-add-empty",
    path: "settings-mcp-servers.html?state=add-empty",
    contentSelector: "dialog.url-dialog form",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-add-checking",
    path: "settings-mcp-servers.html?state=add-checking",
    contentSelector: "dialog.url-dialog .wait",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-add-ready",
    path: "settings-mcp-servers.html?state=add-ready",
    contentSelector: "dialog.url-dialog .url-tools",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-add-plugin-origin",
    path: "settings-mcp-servers.html?state=add-plugin-origin",
    contentSelector: "dialog.url-dialog .warn",
    nonTextParts: [{ selector: "dialog.url-dialog .warn svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-choice",
    path: "settings-mcp-servers.html?state=sign-in-choice",
    contentSelector: "dialog.url-dialog .setup-acts .btn--accent",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-sign-in-long-host",
    path: "settings-mcp-servers.html?state=sign-in-long-host",
    contentSelector: "dialog.url-dialog .hx-row",
    nonTextParts: [{ selector: "dialog.url-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-open-failed",
    path: "settings-mcp-servers.html?state=sign-in-open-failed",
    contentSelector: "dialog.url-dialog .url-waiting .fl-err",
    nonTextParts: [{ selector: "dialog.url-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-paste",
    path: "settings-mcp-servers.html?state=sign-in-paste",
    contentSelector: "dialog.url-dialog .url-paste",
    nonTextParts: [{ selector: "dialog.url-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-timed-out",
    path: "settings-mcp-servers.html?state=sign-in-timed-out",
    contentSelector: 'dialog.url-dialog [role="alert"]',
    nonTextParts: [],
  },
  {
    name: "settings-mcp-token",
    path: "settings-mcp-servers.html?state=token",
    contentSelector: 'dialog.url-dialog input[type="password"]',
    nonTextParts: [],
  },
  {
    name: "settings-mcp-replace-several",
    path: "settings-mcp-servers.html?state=replace-several",
    contentSelector: "dialog.confirm-dialog .options",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-replace-stale",
    path: "settings-mcp-servers.html?state=replace-stale",
    contentSelector: "dialog.confirm-dialog .fl-err",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-sign-in-opened",
    path: "settings-mcp-servers.html?state=sign-in-opened",
    contentSelector: "dialog.url-dialog .url-stuck",
    nonTextParts: [{ selector: "dialog.url-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-paste-opened",
    path: "settings-mcp-servers.html?state=sign-in-paste-opened",
    contentSelector: "dialog.url-dialog .url-paste",
    nonTextParts: [{ selector: "dialog.url-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-mcp-sign-in-ready",
    path: "settings-mcp-servers.html?state=sign-in-ready",
    contentSelector: "dialog.url-dialog .url-tools",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-replace-writing",
    path: "settings-mcp-servers.html?state=replace-writing",
    contentSelector: 'dialog.confirm-dialog [role="status"]',
    nonTextParts: [],
  },
  {
    name: "settings-mcp-replace-unread",
    path: "settings-mcp-servers.html?state=replace-unread",
    contentSelector: "dialog.confirm-dialog .fl-err",
    nonTextParts: [],
  },
  {
    name: "settings-mcp-url-page-none",
    path: "settings-mcp-servers.html?state=url-page-none",
    contentSelector: ".mcp-record .mcp-value",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-url-page-long",
    path: "settings-mcp-servers.html?state=url-page-long",
    contentSelector: ".mcp-record .mcp-value",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-url-page-token",
    path: "settings-mcp-servers.html?state=url-page-token",
    contentSelector: ".mcp-record .mcp-value",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-url-page-oauth",
    path: "settings-mcp-servers.html?state=url-page-oauth",
    contentSelector: ".mcp-record .mcp-value",
    nonTextParts: [
      { selector: ".mcp-record .toggle", kind: "boundary" },
      { selector: ".mcp-head-mark svg", kind: "mark" },
    ],
  },
  {
    name: "settings-mcp-urls-long",
    path: "settings-mcp-servers.html?state=urls-long",
    contentSelector: '.mcp-group[aria-label="Added by URL"] .mcp-row',
    nonTextParts: [
      { selector: ".mcp-row .toggle", kind: "boundary" },
      { selector: ".mcp-row .profile-mark svg", kind: "mark" },
    ],
  },
  // The "agent tools" note of each Connection whose plugin offers an MCP server: on, off, and needs sign-in.
  {
    name: "settings-connections",
    path: "settings-connections.html",
    contentSelector: ".conn-tools",
    nonTextParts: [
      { selector: ".conn-tools.is-on .dot", kind: "mark" },
      { selector: ".conn-tools.is-fail .dot", kind: "mark" },
    ],
  },
  // The setup of a Slack Connection: the token field before and after something is pasted, Slack's refusal,
  // the wait for the browser (and the paste when nothing listens), and the Reconnect with and without the field.
  {
    name: "settings-connections-slack-setup",
    path: "settings-connections.html?state=slack-setup",
    contentSelector: "dialog.setup-dialog .setup-checklist",
    nonTextParts: [{ selector: 'dialog.setup-dialog input[type="password"]', kind: "boundary" }],
  },
  {
    name: "settings-connections-slack-pasted",
    path: "settings-connections.html?state=slack-pasted",
    contentSelector: "dialog.setup-dialog .setup-checklist",
    nonTextParts: [{ selector: 'dialog.setup-dialog input[type="password"]', kind: "boundary" }],
  },
  {
    name: "settings-connections-slack-refused",
    path: "settings-connections.html?state=slack-refused",
    contentSelector: 'dialog.setup-dialog [role="alert"]',
    nonTextParts: [{ selector: 'dialog.setup-dialog input[type="password"]', kind: "boundary" }],
  },
  {
    name: "settings-connections-slack-waiting",
    path: "settings-connections.html?state=slack-waiting",
    contentSelector: "dialog.setup-dialog .hx-row",
    nonTextParts: [{ selector: "dialog.setup-dialog .hx-mark svg", kind: "mark" }],
  },
  {
    name: "settings-connections-slack-paste",
    path: "settings-connections.html?state=slack-paste",
    contentSelector: "dialog.setup-dialog .setup-paste",
    nonTextParts: [
      { selector: "dialog.setup-dialog .hx-mark svg", kind: "mark" },
      { selector: "dialog.setup-dialog .setup-paste input", kind: "boundary" },
    ],
  },
  {
    name: "settings-connections-slack-reconnect",
    path: "settings-connections.html?state=slack-reconnect",
    contentSelector: "dialog.setup-dialog .setup-switches",
    nonTextParts: [{ selector: "dialog.setup-dialog .setup-switches svg", kind: "mark" }],
  },
  {
    name: "settings-connections-slack-reconnect-app",
    path: "settings-connections.html?state=slack-reconnect-app",
    contentSelector: "dialog.setup-dialog .setup-checklist",
    nonTextParts: [{ selector: 'dialog.setup-dialog input[type="password"]', kind: "boundary" }],
  },
  // The composer's `+` menu with the thread's MCP servers, on a started thread and on a Draft Thread, and the thread's
  // lines about a server left out at the start and a refused call.
  {
    name: "thread-mcp-menu",
    path: "thread-mcp.html",
    contentSelector: ".plus-sub .plus-row",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".plus-sub .toggle", kind: "boundary" },
      { selector: ".plus-sub .field--select", kind: "boundary" },
      { selector: ".plus-sub .plus-row-mark svg", kind: "mark" },
      { selector: ".plus-dot", kind: "mark" },
    ],
  },
  {
    name: "draft-mcp-menu",
    path: "draft-mcp.html",
    contentSelector: ".plus-sub .plus-row",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".plus-sub .toggle", kind: "boundary" },
      { selector: ".plus-sub .field--select", kind: "boundary" },
      { selector: ".plus-sub .plus-row-mark svg", kind: "mark" },
      { selector: ".plus-dot", kind: "mark" },
    ],
  },
  {
    name: "thread-mcp-lines",
    path: "thread-mcp.html?state=lines",
    contentSelector: ".error-note button",
    nonTextParts: [
      { selector: COMPOSER_SELECTOR, kind: "boundary" },
      { selector: ".error-note .dot", kind: "mark" },
      { selector: ".plus-dot", kind: "mark" },
    ],
  },
];

/**
 * Returns every variant of `screens`: each screen in all six themes, at
 * every scale, with every glass level. Ordered by theme, then screen, then
 * scale, then glass, so the order is the same on every run.
 */
export function listUiVariants(screens: ReadonlyArray<UiScreen> = UI_SCREENS): UiVariant[] {
  return ALL_THEMES.flatMap((theme) =>
    screens.flatMap((screen) =>
      SCALES.flatMap((scale) =>
        GLASS_PERCENTS.map((glassPercent) => ({ screen, theme, scale, glassPercent })),
      ),
    ),
  );
}

/**
 * The theme whose shard measures the metrics of the whole run (the `run/...`
 * keys, such as the glyph pairs), because they do not depend on the theme and
 * one measurement is enough. It is the first of `ALL_THEMES`. A run that
 * measures only some themes (`ui:metrics --themes`) measures and compares the
 * run-wide metrics if and only if it includes this theme.
 */
export const RUN_WIDE_THEME: string = ALL_THEMES[0] ?? "";

/**
 * Parses the value of `--themes`, a comma-separated list of theme names, and
 * returns the names in the order given. Fails when the list is empty, names a
 * theme twice, or names a theme that is not in `ALL_THEMES`; the message lists
 * the valid names.
 */
export function parseThemeList(text: string): string[] {
  const names = text.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !ALL_THEMES.includes(name));
  if (unknown.length > 0) {
    const shown = unknown.map((name) => `"${name}"`).join(", ");
    throw new Error(`Unknown theme ${shown} in --themes. The themes are ${ALL_THEMES.join(", ")}.`);
  }
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`The theme "${repeated}" appears twice in --themes.`);
  }
  return names;
}

/**
 * Parses the value of `--screens`, a comma-separated list of screen names, and
 * returns the names in the order given. Fails when the list is empty, names a
 * screen twice, or names a screen that is not in `UI_SCREENS`; the message
 * lists the valid names.
 */
export function parseScreenList(text: string): string[] {
  const valid = UI_SCREENS.map((screen) => screen.name);
  const names = text.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !valid.includes(name));
  if (unknown.length > 0) {
    const shown = unknown.map((name) => `"${name}"`).join(", ");
    throw new Error(`Unknown screen ${shown} in --screens. The screens are ${valid.join(", ")}.`);
  }
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`The screen "${repeated}" appears twice in --screens.`);
  }
  return names;
}

/** Returns whether `theme` is a dark theme, which a Mac in dark appearance shows. */
export function isDarkTheme(theme: string): boolean {
  return (NIGHT_THEMES as ReadonlyArray<string>).includes(theme);
}

/**
 * Returns the address of the variant's page: the screen's specimen page
 * under `specimensUrl`, with `theme` and `glass` merged into the screen's own
 * query.
 */
export function buildVariantUrl(specimensUrl: string, variant: UiVariant): string {
  const url = new URL(variant.screen.path, specimensUrl);
  url.searchParams.set("theme", variant.theme);
  url.searchParams.set("glass", String(variant.glassPercent));
  return url.href;
}

/** Returns the variant's name for messages, such as `thread-long, orient-express, 2x, glass 0`. */
export function describeVariant(variant: UiVariant): string {
  return `${variant.screen.name}, ${variant.theme}, ${String(variant.scale)}x, glass ${String(variant.glassPercent)}`;
}
