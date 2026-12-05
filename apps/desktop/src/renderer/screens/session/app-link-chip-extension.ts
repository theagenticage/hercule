/**
 * How the message field holds an internal `hercule://` link. In the document a
 * valid link is an inline atomic chip node; in the plain text the field reads
 * and writes it keeps its exact original source (`raw`), so controlled drafts,
 * copy/paste and undo/redo round-trip losslessly.
 */
import { Extension, Node } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import {
  APP_LINK_URI_PREFIX,
  findAppLinks,
  type AppLinkKind,
  type AppLinkMatch,
} from "@hercule/client-core";
import { buildAppLinkChipSpec } from "./app-link-chip-markup";
import { CONVERT_ALL_REFERENCES, readDocumentText, readLeafText } from "./skill-chip-extension";

/** The inline atomic chip node for an internal `hercule://` link. */
export const AppLinkChipNode = Node.create({
  name: "appLink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "session" },
      target: { default: "" },
      label: { default: null },
      raw: { default: "" },
    };
  },
  renderHTML: ({ node }) =>
    buildAppLinkChipSpec(
      String(node.attrs.kind) as AppLinkKind,
      String(node.attrs.target),
      node.attrs.label === null ? undefined : String(node.attrs.label),
      { placement: "composer", interactive: String(node.attrs.kind) !== "project" },
    ),
  renderText: ({ node }) => String(node.attrs.raw ?? ""),
});

interface PlacedAppLink {
  readonly from: number;
  readonly to: number;
  readonly match: AppLinkMatch;
}

const placeAppLinks = (
  doc: ProseMirrorNode,
  matches: ReadonlyArray<AppLinkMatch>,
): PlacedAppLink[] => {
  const placed: PlacedAppLink[] = [];
  let offset = 0;
  let next = 0;
  doc.forEach((paragraph, paragraphPosition, index) => {
    if (index > 0) offset += 1;
    paragraph.forEach((child, childPosition) => {
      if (!child.isText) {
        offset += readLeafText(child).length;
        return;
      }
      const runStart = offset;
      const runEnd = offset + (child.text ?? "").length;
      for (; next < matches.length && matches[next]!.start < runEnd; next += 1) {
        const match = matches[next]!;
        if (match.start < runStart || match.end > runEnd) continue;
        const from = paragraphPosition + 1 + childPosition + (match.start - runStart);
        placed.push({ from, to: from + match.end - match.start, match });
      }
      offset = runEnd;
    });
  });
  return placed;
};

interface AppLinkChipPlace {
  readonly position: number;
  readonly offset: number;
  readonly raw: string;
}

const findAppLinkChips = (doc: ProseMirrorNode): AppLinkChipPlace[] => {
  const chips: AppLinkChipPlace[] = [];
  let offset = 0;
  doc.forEach((paragraph, paragraphPosition, index) => {
    if (index > 0) offset += 1;
    paragraph.forEach((child, childPosition) => {
      if (child.type.name === "appLink") {
        chips.push({
          position: paragraphPosition + 1 + childPosition,
          offset,
          raw: String(child.attrs.raw ?? ""),
        });
      }
      offset += child.isText ? (child.text ?? "").length : readLeafText(child).length;
    });
  });
  return chips;
};

/**
 * Returns the extension that converts valid `hercule://` links in prose into
 * `AppLinkChipNode` atoms and dissolves any chip whose source text is no longer
 * a valid link (for example when wrapped in Markdown code).
 */
export const buildAppLinkChipExtension = () =>
  Extension.create({
    name: "appLinkChips",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          appendTransaction: (transactions, _oldState, newState) => {
            const convertAll = transactions.some((tr) => tr.getMeta(CONVERT_ALL_REFERENCES));
            if (!convertAll && !transactions.some((tr) => tr.docChanged)) return null;
            const text = readDocumentText(newState.doc);
            const existingChips = findAppLinkChips(newState.doc);
            if (!text.toLowerCase().includes(APP_LINK_URI_PREFIX) && existingChips.length === 0) {
              return null;
            }
            const matches = findAppLinks(text);
            const matchesByOffset = new Map(matches.map((match) => [match.start, match]));

            const staleChips = existingChips.filter(
              (chip) => matchesByOffset.get(chip.offset)?.raw !== chip.raw,
            );
            const tr = newState.tr;
            for (const { position, raw } of staleChips.reverse()) {
              tr.replaceWith(position, position + 1, newState.schema.text(raw));
            }

            const caret = tr.selection.empty ? tr.selection.head : null;
            const chipNode = newState.schema.nodes.appLink!;
            const replacements = placeAppLinks(tr.doc, matches).filter(
              ({ to }) => convertAll || caret !== to,
            );
            for (const { from, to, match } of replacements.reverse()) {
              tr.replaceWith(
                from,
                to,
                chipNode.create({
                  kind: match.kind,
                  target: match.target,
                  label: match.label ?? null,
                  raw: match.raw,
                }),
              );
            }
            return tr.docChanged ? tr : null;
          },
        }),
      ];
    },
  });
