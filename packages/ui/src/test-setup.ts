import { afterEach, vi } from "vitest";
import { configure } from "@testing-library/dom";

afterEach(async () => {
  // Under `isolate: false`, @testing-library/react's own top-level `afterEach(cleanup)`
  // only binds to the first file that imports it.
  const { cleanup } = await import("@testing-library/react");
  cleanup();
  vi.useRealTimers();
});

/**
 * Lets `waitFor`, `findBy*` and `waitForElementToBeRemoved` wait up to 30
 * seconds, in place of Testing Library's 1 second, as the desktop renderer's
 * tests do. The wait ends as soon as its condition holds, so a passing test is
 * not slower. The limit catches a hang, not a slow machine: with every core
 * busy, a screen that renders in 100 ms alone takes more than a second, and a
 * test that is correct fails.
 */
configure({ asyncUtilTimeout: 30_000 });

/**
 * jsdom implements neither the pointer-capture API nor scrollIntoView, and has
 * no ResizeObserver, so the primitives built on Radix cannot open without these.
 * It has no `scrollTo` either, on the window or on an element. The router
 * calls both on every navigation: the window's would print a "not implemented"
 * line per test, and a missing element one fails with an error.
 */
Element.prototype.hasPointerCapture = () => false;
Element.prototype.setPointerCapture = () => {};
Element.prototype.releasePointerCapture = () => {};
Element.prototype.scrollIntoView = () => {};

/** jsdom runs no animations, so an element has none. */
Element.prototype.getAnimations = () => [];

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

window.scrollTo = () => {};
Element.prototype.scrollTo = () => {};

/**
 * jsdom does no layout, so `Range` has no `getClientRects`. The workflow
 * editor's text editor calls it to position the cursor and popups. This stub
 * returns an empty list, as a browser does for text that is not rendered.
 */
Range.prototype.getClientRects = function () {
  return Object.assign([], { item: () => null });
};

/**
 * jsdom has no object URLs. This stub hands out a fresh `blob:` URL per call,
 * as a browser does, so a test can tell two URLs apart and spy on the revoke.
 */
let objectUrlCount = 0;
URL.createObjectURL = () => `blob:jsdom/${String((objectUrlCount += 1))}`;
URL.revokeObjectURL = () => {};

/**
 * jsdom has no IntersectionObserver, and it does no layout, so nothing could
 * tell what is on screen. This stub reports every watched element on screen
 * as soon as it is watched, as a browser does for an element in view.
 */
globalThis.IntersectionObserver = class {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [0];
  private readonly callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element): void {
    this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
  }
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
};

/**
 * jsdom has no popover API. The floating Thread Card closes itself with
 * `hidePopover`, so a test that renders it would fail without these. The
 * stubs only keep the open state, as a browser does: jsdom draws nothing, so
 * a test reads what the popover holds rather than whether it shows.
 */
const openPopovers = new WeakSet<HTMLElement>();
HTMLElement.prototype.togglePopover = function (this: HTMLElement, force?: boolean) {
  const open = force ?? !openPopovers.has(this);
  if (open) openPopovers.add(this);
  else openPopovers.delete(this);
  return open;
};
HTMLElement.prototype.showPopover = function (this: HTMLElement) {
  openPopovers.add(this);
};
HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
  openPopovers.delete(this);
};
