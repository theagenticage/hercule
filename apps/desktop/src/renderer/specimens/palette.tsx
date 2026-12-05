/**
 * The palette specimen: the app's real shell with the command palette open
 * over it, drawn from the records in palette-fixture.ts. No capture script
 * draws it yet; open it in the dev server for a check by eye.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`,
 * and its state from `?state=`:
 *
 * - `empty`, the default: no query, Recent and the suggested commands;
 * - `typing`: a query that matches threads, commands and projects;
 * - `long`: a query that fills every section, so the list scrolls;
 * - `none`: a query that matches nothing;
 * - `commands`: the `>` query, which lists commands only;
 * - `older`: a query that matches two threads of the sidebar and three Done
 *   threads from before its 14 days, which the page's stand-in controller
 *   answers the palette's search for, so "Older threads" shows under them;
 * - `closed`: the palette is left shut, for a script that opens it.
 *
 * `?threads=1000` replaces the made-up threads with that many generated ones.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { WEBSHOP_DRAFT } from "./draft-fixture";
import { buildFixtureIdConverter } from "./fixture-ids";
import { pressPart, typeInto, waitForPart } from "./mcp-script";
import { choosePaletteFixture, type PaletteState } from "./palette-fixture";
import { mountDraftSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";

const STATES: readonly PaletteState[] = [
  "closed",
  "empty",
  "typing",
  "long",
  "none",
  "commands",
  "older",
];

/** Waits until the palette lists the Done threads the stand-in controller found. */
const waitForOlderThreads = async (): Promise<void> => {
  const deadline = performance.now() + 5000;
  while (!document.body.textContent?.includes("Export last year's invoices")) {
    if (performance.now() > deadline)
      throw new Error("The palette never listed the older threads.");
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
};

const params = new URLSearchParams(location.search);
const state = STATES.find((each) => each === (params.get("state") ?? "empty"));
if (state === undefined) {
  throw new Error(
    `Unknown state "${params.get("state") ?? ""}" in the URL. Use one of: ${STATES.join(", ")}.`,
  );
}
const fixture = choosePaletteFixture(state, Number(params.get("threads") ?? 0));
const { query } = fixture;
// The client decodes the stand-in controller's answer and refuses an id that is not a UUIDv7, so
// this state gives every record the UUID the answer's records name, the answer included.
const convertIds = buildFixtureIdConverter({ records: fixture.records, draft: WEBSHOP_DRAFT });
const [records, draft] =
  state === "older"
    ? [convertIds(fixture.records), convertIds(WEBSHOP_DRAFT)]
    : [fixture.records, WEBSHOP_DRAFT];

await mountDraftSpecimen(records, draft);

if (state !== "closed") {
  // The palette's code loads the first time it opens.
  await pressPart('button[title="Search ⌘K"]');
  await waitForPart(".palette-input");
  if (query !== "") await typeInto(".palette-input", query);
  await waitForPart(".palette-row");
  // The older threads arrive after the typing pause and the stand-in controller's answer.
  if (state === "older") await waitForOlderThreads();
  // The list is drawn for the typed text a frame later.
  await new Promise((resolve) => requestAnimationFrame(resolve));
}
await markSheetReady();
