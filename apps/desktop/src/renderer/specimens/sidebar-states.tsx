/**
 * The sidebar states specimen: the app's real shell and sidebar, drawn from
 * one scene of sidebar-states-fixture.ts, to check by eye the states the
 * Bureau book never draws. `node scripts/capture-sidebar-states.ts` captures
 * every scene in both themes.
 *
 * The page takes its scene from `?scene=1` to `?scene=18`, and its theme from
 * `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { flushSync } from "react-dom";
import { SIDEBAR_SCENES, type SidebarScene } from "./sidebar-states-fixture";
import { mountSidebarSpecimen } from "./shell-page";
import type { SidebarFace } from "../shell/sidebar-face";
import { markSheetReady } from "./sheet-page";

/** Returns the scene the page's `?scene=` names. Fails when it names none of the scenes. */
function readScene(): SidebarScene {
  const number = new URLSearchParams(location.search).get("scene") ?? "";
  const scene = SIDEBAR_SCENES[Number(number) - 1];
  if (!/^[1-9]\d*$/.test(number) || scene === undefined) {
    throw new Error(
      `Unknown scene "${number}" in the URL. Use ?scene=1 to ?scene=${String(SIDEBAR_SCENES.length)}.`,
    );
  }
  return scene;
}

/**
 * Presses the sidebar's "more" row whose text is `label`, as a click would,
 * and waits for the sidebar to draw the threads it showed. Fails when no
 * "more" row has that text, or when the row is still there afterwards.
 */
function pressMoreRow(label: string): void {
  const findRow = () =>
    [...document.querySelectorAll<HTMLElement>(".side-row--more")].find(
      (row) => row.textContent === label,
    );
  const row = findRow();
  if (row === undefined) throw new Error(`The sidebar has no "more" row "${label}".`);
  // The click's state update is drawn before flushSync returns.
  flushSync(() => {
    row.click();
  });
  if (findRow() !== undefined) {
    throw new Error(`The sidebar still shows "${label}" after it was pressed.`);
  }
}

/**
 * Presses the Done shelf's heading, as a click would, and waits for the
 * sidebar to draw the shelf open. Fails when the sidebar has no Done shelf,
 * or when the shelf is still closed afterwards.
 */
function openDoneShelf(): void {
  const heading = [...document.querySelectorAll<HTMLElement>(".side-h--shelf > button")].find(
    (button) => button.textContent?.startsWith("Done") === true,
  );
  if (heading === undefined) {
    throw new Error("The sidebar has no Done shelf: no thread is marked done.");
  }
  flushSync(() => {
    heading.click();
  });
  if (heading.getAttribute("aria-expanded") !== "true") {
    throw new Error("The Done shelf is still closed after its heading was pressed.");
  }
}

/**
 * Returns the row of the group titled `title`. Fails when no row of the
 * sidebar has that title.
 */
function findGroupRow(title: string): HTMLElement {
  const row = [...document.querySelectorAll<HTMLElement>(".side-thread")].find(
    (each) => each.querySelector(".side-name")?.textContent === title,
  );
  if (row === undefined) throw new Error(`The sidebar has no row titled "${title}".`);
  return row;
}

/**
 * Presses the dots of the group titled `title`, as a click would, and waits
 * for the sidebar to draw the group's lines. Fails when the row has no dots,
 * or when the group is still folded afterwards.
 */
function unfoldGroup(title: string): void {
  const dots = findGroupRow(title).querySelector<HTMLElement>(".side-dots");
  if (dots === null) throw new Error(`The row "${title}" has no dots to press.`);
  flushSync(() => {
    dots.click();
  });
  if (dots.getAttribute("aria-expanded") !== "true") {
    throw new Error(`The group "${title}" is still folded after its dots were pressed.`);
  }
}

/** How long the page waits for the card of a row to show, in milliseconds. */
const CARD_WAIT_MS = 2_000;

/**
 * Rests the pointer on the row of the group titled `title`, as a moved mouse
 * would, and waits for its card to show beside the sidebar. Sets
 * `data-card-shown` on `<html>`, which the capture reads to include the card
 * in its picture. Fails when the card does not show in time.
 */
async function showGroupCard(title: string): Promise<void> {
  const link = findGroupRow(title).querySelector<HTMLElement>("a");
  if (link === null) throw new Error(`The row "${title}" has no link to rest the pointer on.`);
  link.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  // The page's `Date` is stopped, so the wait counts with `performance.now`.
  const deadline = performance.now() + CARD_WAIT_MS;
  while (document.querySelector(".thread-hover:popover-open") === null) {
    if (performance.now() > deadline) throw new Error(`The card of "${title}" did not show.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  document.documentElement.dataset.cardShown = "";
}

/**
 * Presses the face switch's segment for `face`, as a click would, and waits
 * for the sidebar to draw that face. Fails when the switch has no such
 * segment, or when the segment is not selected afterwards.
 */
function pressFaceSegment(face: SidebarFace): void {
  const label = face === "threads" ? "Threads" : "Work";
  const segment = [...document.querySelectorAll<HTMLElement>('.seg--side [role="tab"]')].find(
    // The Work segment ends in its To do count, so only its first text is the label.
    (tab) => tab.firstChild?.textContent === label,
  );
  if (segment === undefined) throw new Error(`The face switch has no "${label}" segment.`);
  flushSync(() => {
    segment.click();
  });
  if (segment.getAttribute("aria-selected") !== "true") {
    throw new Error(`The "${label}" segment is not selected after it was pressed.`);
  }
}

/**
 * Presses the Arrange threads button, as a click would, and waits for its menu
 * to open. Fails when the sidebar has no such button, or when the menu is
 * still closed afterwards.
 */
function openArrangeMenu(): void {
  const button = document.querySelector<HTMLElement>('[aria-label="Arrange threads"]');
  if (button === null) throw new Error("The sidebar has no Arrange threads button.");
  flushSync(() => {
    button.click();
  });
  if (document.querySelector('[role="menu"][aria-label="Arrange threads"]:popover-open') === null) {
    throw new Error("The Arrange threads menu is still closed after its button was pressed.");
  }
}

/**
 * Right-clicks the row of the group titled `title`, as a mouse would, waits
 * for its context menu to load and open, and presses Snooze, which shows the
 * choices. Fails when the menu does not open, has no Snooze item, or still
 * shows its items afterwards.
 */
async function openSnoozeChoices(title: string): Promise<void> {
  const link = findGroupRow(title).querySelector<HTMLElement>("a");
  if (link === null) throw new Error(`The row "${title}" has no link to right-click.`);
  const { left, top } = link.getBoundingClientRect();
  link.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: left + 120,
      clientY: top + 20,
    }),
  );
  // The menu's code loads on the first right-click. The page's `Date` is stopped, so the wait counts with `performance.now`.
  const deadline = performance.now() + CARD_WAIT_MS;
  while (document.querySelector(".session-menu:popover-open [data-item='snooze']") === null) {
    if (performance.now() > deadline) throw new Error(`The menu of "${title}" did not open.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  flushSync(() => {
    document.querySelector<HTMLElement>(".session-menu [data-item='snooze']")!.click();
  });
  if (document.querySelector(".session-menu [data-item='snooze:news']") === null) {
    throw new Error("The Snooze choices are not showing after Snooze was pressed.");
  }
}

const scene = readScene();
// The capture script reads this to know how many scenes there are to capture.
document.documentElement.dataset.sceneCount = String(SIDEBAR_SCENES.length);
await mountSidebarSpecimen(scene.records, scene.path, scene.unsentThreadIds);
if (scene.pressMore !== null) pressMoreRow(scene.pressMore);
if (scene.openDoneShelf) openDoneShelf();
if (scene.unfoldGroup !== null) unfoldGroup(scene.unfoldGroup);
pressFaceSegment(scene.face);
if (scene.showCardOf !== null) await showGroupCard(scene.showCardOf);
if (scene.openArrangeMenu) openArrangeMenu();
if (scene.openSnoozeChoicesOf !== null) await openSnoozeChoices(scene.openSnoozeChoicesOf);
await markSheetReady();
