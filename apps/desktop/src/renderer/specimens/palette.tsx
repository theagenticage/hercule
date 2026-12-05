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
 * - `server`: a query that finds one thread of the sidebar, a Done thread from
 *   before its 14 days, five passages of transcripts, three Tasks and three
 *   Inbox things, all answered by the page's stand-in controller,
 *   so every section the controller fills shows;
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
  "server",
];

/** Waits until the palette lists `text`, a row the stand-in controller's answer holds. */
const waitForServerRow = async (text: string): Promise<void> => {
  const deadline = performance.now() + 5000;
  while (!document.body.textContent?.includes(text)) {
    if (performance.now() > deadline)
      throw new Error(`The palette never listed "${text}" from the stand-in controller.`);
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
  state === "older" || state === "server"
    ? [convertIds(fixture.records), convertIds(WEBSHOP_DRAFT)]
    : [fixture.records, WEBSHOP_DRAFT];

await mountDraftSpecimen(records, draft);

if (state !== "closed") {
  // The palette's code loads the first time it opens.
  await pressPart('button[title="Search ⌘K"]');
  await waitForPart(".palette-input");
  if (query !== "") await typeInto(".palette-input", query);
  await waitForPart(".palette-row");
  // The server sections arrive after the typing pause and the stand-in controller's answers.
  if (state === "older") await waitForServerRow("Export last year's invoices");
  if (state === "server") await waitForServerRow("Log webhook payloads for debugging");
  // The list is drawn for the typed text a frame later.
  await new Promise((resolve) => requestAnimationFrame(resolve));
}
await markSheetReady();
