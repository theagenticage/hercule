/**
 * Shared markup spec for an internal link chip, used by ProseMirror's
 * `renderHTML` in the composer and by React's `AppLinkChip` in transcripts.
 */
import "./app-link-chip.css";
import {
  describeAppLinkFallback,
  describeAppLinkKind,
  type AppLinkKind,
} from "@hercule/client-core";
import type { SkillChipElementSpec, SkillChipPlacement, SkillChipSpec } from "./skill-chip-markup";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const ICON_PATHS: Readonly<Record<AppLinkKind, ReadonlyArray<string>>> = {
  session: [
    "M3 4.2a1.4 1.4 0 0 1 1.4-1.4h7.2A1.4 1.4 0 0 1 13 4.2v5.4a1.4 1.4 0 0 1-1.4 1.4H6.8L4 13.2V11h-.2A.8.8 0 0 1 3 10.2z",
  ],
  workflow: ["M3.2 4.5h3.2v3H3.2z", "M9.6 8.5h3.2v3H9.6z", "M6.4 6h1.6v4h1.6"],
  run: ["M5 3.6 12.2 8 5 12.4z"],
  task: ["M3.5 3.5h9v9h-9z", "M6 8.2 7.5 9.7 10.5 6.4"],
  assistant: ["M8 2.8a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2z", "M3.5 13a4.5 4.5 0 0 1 9 0"],
  discussion: ["M3 4h7.2v5.2H6L4 11V9.2H3z", "M10.2 6.5H13v4.8h-1v1.7l-1.8-1.7H7.4"],
  wiki: [
    "M3.4 3.4h4a1.6 1.6 0 0 1 1.6 1.6v7.6a1.4 1.4 0 0 0-1.4-1.4H3.4z",
    "M12.6 3.4h-4A1.6 1.6 0 0 0 7 5v7.6a1.4 1.4 0 0 1 1.4-1.4h4.2z",
  ],
  project: ["M2.8 4.4h4l1.2 1.4h5.2v6.4H2.8z"],
  machine: ["M3.2 3.8h9.6v6H3.2z", "M5.8 12.4h4.4M8 9.8v2.6"],
  inbox: ["M3 4h10l.8 5.2v3H2.2v-3z", "M2.2 9.2h3.4l.9 1.3h3l.9-1.3h3.4"],
};

const buildKindIconSpec = (kind: AppLinkKind): SkillChipElementSpec => [
  `${SVG_NAMESPACE} svg`,
  {
    class: "ic",
    viewBox: "0 0 16 16",
    width: "16",
    height: "16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  },
  ...ICON_PATHS[kind].map((d): SkillChipElementSpec => [`${SVG_NAMESPACE} path`, { d }]),
];

/**
 * Builds the DOM spec for an internal link chip. `tag` defaults to `"span"`
 * (used by ProseMirror and non-navigating chips); interactive transcript chips
 * pass `"button"`.
 */
export const buildAppLinkChipSpec = (
  kind: AppLinkKind,
  target: string,
  label: string | undefined,
  {
    placement = "composer",
    interactive = false,
  }: { readonly placement?: SkillChipPlacement; readonly interactive?: boolean } = {},
): SkillChipElementSpec => {
  const display = label ?? describeAppLinkFallback(kind, target);
  const tag = interactive ? "button" : "span";
  const attributes: Record<string, string> = {
    class: interactive ? "app-link-chip app-link-chip--interactive" : "app-link-chip",
    "data-app-link-kind": kind,
    "data-app-link-target": target,
    "data-placement": placement,
    title: `${describeAppLinkKind(kind)}: ${display}`,
    ...(interactive ? { type: "button" } : {}),
  };
  const children: SkillChipSpec[] = [buildKindIconSpec(kind), display];
  return [tag, attributes, ...children];
};
