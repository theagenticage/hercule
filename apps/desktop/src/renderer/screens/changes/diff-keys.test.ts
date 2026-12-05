/**
 * Tests `readDiffKey`, which reads the Changes surface's single-letter keys
 * and leaves alone a key typed into a text field, even one in a shadow root,
 * and a key held with ⌘, ⌃ or ⌥.
 */
import { describe, expect, it } from "vitest";
import { readDiffKey } from "./diff-keys";

/** Dispatches a keydown of `key` on `target` and returns what `readDiffKey` read from it. */
const pressOn = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  let read: ReturnType<typeof readDiffKey> = undefined;
  const listener = (event: Event): void => {
    read = readDiffKey(event as KeyboardEvent);
  };
  document.addEventListener("keydown", listener);
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, composed: true, ...init }),
  );
  document.removeEventListener("keydown", listener);
  return read;
};

describe("readDiffKey", () => {
  it("reads j, ], k, [, v, n, p and a pressed on the surface", () => {
    const surface = document.body.appendChild(document.createElement("div"));
    expect(pressOn(surface, "j")).toBe("nextFile");
    expect(pressOn(surface, "]")).toBe("nextFile");
    expect(pressOn(surface, "k")).toBe("previousFile");
    expect(pressOn(surface, "[")).toBe("previousFile");
    expect(pressOn(surface, "v")).toBe("toggleViewed");
    expect(pressOn(surface, "n")).toBe("nextComment");
    expect(pressOn(surface, "p")).toBe("previousComment");
    expect(pressOn(surface, "a")).toBe("toggleComment");
    expect(pressOn(surface, "x")).toBeUndefined();
    surface.remove();
  });

  it("leaves a key held with ⌘, ⌃ or ⌥ to the system and the menu", () => {
    const surface = document.body.appendChild(document.createElement("div"));
    expect(pressOn(surface, "j", { metaKey: true })).toBeUndefined();
    expect(pressOn(surface, "j", { ctrlKey: true })).toBeUndefined();
    expect(pressOn(surface, "v", { altKey: true })).toBeUndefined();
    surface.remove();
  });

  it("leaves a key typed into a text area inside a shadow root to the text area", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const field = host
      .attachShadow({ mode: "open" })
      .appendChild(document.createElement("textarea"));
    // The event reaches the document retargeted at the host, which is no text field.
    expect(pressOn(field, "j")).toBeUndefined();
    expect(pressOn(field, "v")).toBeUndefined();
    // n, p and a typed into a comment's form in the diff write the letter, never step or include.
    expect(pressOn(field, "n")).toBeUndefined();
    expect(pressOn(field, "p")).toBeUndefined();
    expect(pressOn(field, "a")).toBeUndefined();
    host.remove();
  });

  it("leaves a key typed into an ordinary input to the input", () => {
    const input = document.body.appendChild(document.createElement("input"));
    expect(pressOn(input, "k")).toBeUndefined();
    input.remove();
  });
});
