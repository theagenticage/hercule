import { describe, expect, it } from "vitest";
import { isUndoKey, type DeskKeyPress } from "./desk-keys";

const NO_MODIFIERS = { shiftKey: false, altKey: false, metaKey: false, ctrlKey: false };

const press = (key: string, held: Partial<DeskKeyPress> = {}): DeskKeyPress => ({
  key,
  ...NO_MODIFIERS,
  ...held,
});

describe("isUndoKey", () => {
  it("matches Cmd+Z on mac and Ctrl+Z on linux, rejecting opposite modifiers, Shift, Alt, and bare Z", () => {
    expect(isUndoKey(press("z", { metaKey: true }), "mac")).toBe(true);
    expect(isUndoKey(press("z", { ctrlKey: true }), "linux")).toBe(true);
    expect(isUndoKey(press("z", { ctrlKey: true }), "mac")).toBe(false);
    expect(isUndoKey(press("z", { metaKey: true }), "linux")).toBe(false);
    expect(isUndoKey(press("Z", { metaKey: true, shiftKey: true }), "mac")).toBe(false);
    expect(isUndoKey(press("z", { metaKey: true, altKey: true }), "mac")).toBe(false);
    expect(isUndoKey(press("z"), "mac")).toBe(false);
  });
});
