/**
 * The artifact frame's files, embedded in the binary: its one document, with
 * the runtime and the base sheet inline, and the web's and the desktop's fonts.
 *
 * Only `./index.ts` loads this module, on the first request for the frame:
 * the text imports are Bun's, and vitest, which loads the controller in every
 * other test, would run `runtime.js` instead of reading it.
 */
import runtime from "./runtime.js" with { type: "text" };
import baseSheet from "./runtime.css" with { type: "text" };
import onestLatin from "../../../../../packages/ui/src/fonts/onest-latin.woff2" with { type: "file" };
import onestLatinExt from "../../../../../packages/ui/src/fonts/onest-latin-ext.woff2" with { type: "file" };
import plexMono400Latin from "../../../../../packages/ui/src/fonts/ibm-plex-mono-400-latin.woff2" with { type: "file" };
import plexMono400LatinExt from "../../../../../packages/ui/src/fonts/ibm-plex-mono-400-latin-ext.woff2" with { type: "file" };
import plexMono500Latin from "../../../../../packages/ui/src/fonts/ibm-plex-mono-500-latin.woff2" with { type: "file" };
import plexMono500LatinExt from "../../../../../packages/ui/src/fonts/ibm-plex-mono-500-latin-ext.woff2" with { type: "file" };
import interLatin from "../../../../desktop/src/renderer/styles/fonts/inter-latin-variable-normal.woff2" with { type: "file" };
import interLatinExt from "../../../../desktop/src/renderer/styles/fonts/inter-latin-ext-variable-normal.woff2" with { type: "file" };
import jetBrainsMonoLatin from "../../../../desktop/src/renderer/styles/fonts/jetbrains-mono-latin-wght-normal.woff2" with { type: "file" };
import jetBrainsMonoLatinExt from "../../../../desktop/src/renderer/styles/fonts/jetbrains-mono-latin-ext-wght-normal.woff2" with { type: "file" };

/**
 * The frame's document. The runtime runs at the end of the body, so the body
 * exists when it starts, and drawing the page replaces it.
 */
export const frameDocument = `<!doctype html>
<html><head><meta charset="utf-8"><style>${baseSheet}</style></head>
<body><script>${runtime}</script></body></html>
`;

/** The embedded font files, by the name the base sheet requests them under. */
export const fontFiles: ReadonlyMap<string, string> = new Map([
  ["onest-latin.woff2", onestLatin],
  ["onest-latin-ext.woff2", onestLatinExt],
  ["ibm-plex-mono-400-latin.woff2", plexMono400Latin],
  ["ibm-plex-mono-400-latin-ext.woff2", plexMono400LatinExt],
  ["ibm-plex-mono-500-latin.woff2", plexMono500Latin],
  ["ibm-plex-mono-500-latin-ext.woff2", plexMono500LatinExt],
  ["inter-latin-variable-normal.woff2", interLatin],
  ["inter-latin-ext-variable-normal.woff2", interLatinExt],
  ["jetbrains-mono-latin-wght-normal.woff2", jetBrainsMonoLatin],
  ["jetbrains-mono-latin-ext-wght-normal.woff2", jetBrainsMonoLatinExt],
]);
