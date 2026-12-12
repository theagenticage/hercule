/**
 * The command palette's read, and the ranking behind it: pure functions over
 * plain items.
 * Reached as `@hercule/client-core/palette`, and left out of the package index
 * on purpose: only the palette's lazily loaded chunk uses it, and the app's
 * first paint has no room for it.
 */
export { readPaletteCorpus, type PaletteCorpus } from "./corpus";
export {
  buildPaletteThreadAndProjectItems,
  type PaletteProjectItem,
  type PaletteThreadItem,
} from "./entries";
export { buildExcerptMarks, type ExcerptMarks } from "./excerpt-marks";
export {
  rankPaletteItems,
  type PaletteItem,
  type PaletteKind,
  type PaletteMatch,
  type PaletteSection,
} from "./rank";
