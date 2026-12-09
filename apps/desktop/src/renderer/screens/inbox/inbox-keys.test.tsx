import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  decideInboxKeyAction,
  readInboxKeyPlace,
  type InboxKeyPlace,
  type InboxKeyPress,
} from "./inbox-keys";

const press = (key: string, overrides: Partial<InboxKeyPress> = {}): InboxKeyPress => ({
  key,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  repeat: false,
  isOnControl: false,
  ...overrides,
});

const decide = (key: string, place: InboxKeyPlace, overrides: Partial<InboxKeyPress> = {}) =>
  decideInboxKeyAction(press(key, overrides), place)?.kind ?? null;

describe("decideInboxKeyAction", () => {
  it("maps list shortcuts, blocks repeat actions (except stepping), and yields Enter/Space to focused controls", () => {
    expect(decideInboxKeyAction(press("j"), "list")).toEqual({
      kind: "step",
      by: 1,
      extend: false,
    });
    expect(decideInboxKeyAction(press("K", { shiftKey: true }), "list")).toEqual({
      kind: "step",
      by: -1,
      extend: true,
    });
    expect(decideInboxKeyAction(press("X", { shiftKey: true }), "list")).toEqual({
      kind: "toggleSelect",
      whole: true,
    });
    expect(decideInboxKeyAction(press("ArrowRight"), "list")).toEqual({
      kind: "fold",
      fold: "open",
    });
    expect(decideInboxKeyAction(press("ArrowLeft"), "list")).toEqual({
      kind: "fold",
      fold: "close",
    });
    expect(decide("e", "list")).toBe("dismiss");
    expect(decide("n", "list")).toBe("startThread");
    expect(decide("t", "list")).toBe("takeOn");
    expect(decide("h", "list")).toBe("handOff");
    expect(decide("l", "list")).toBe("link");
    expect(decide("a", "list", { metaKey: true })).toBe("selectAll");
    expect(decideInboxKeyAction(press("3"), "list")).toEqual({ kind: "pickList", index: 2 });

    expect(decide("8", "list")).toBeNull();
    expect(decide("e", "list", { metaKey: true })).toBeNull();
    expect(decide("e", "list", { repeat: true })).toBeNull();
    expect(decide("Enter", "list", { repeat: true })).toBeNull();
    expect(decide("j", "list", { repeat: true })).toBe("step");
    expect(decide("Enter", "list", { isOnControl: true })).toBeNull();
    expect(decide(" ", "list", { isOnControl: true })).toBeNull();
  });

  it("scopes keys by region (rail, bar, field, overlay, outside), Escape behavior, and F6 region cycling", () => {
    for (const place of ["rail", "bar", "overlay", "field", "outside"] as const) {
      expect(decide("e", place)).toBeNull();
      expect(decide("j", place)).toBeNull();
    }
    expect(decideInboxKeyAction(press("2"), "rail")).toEqual({ kind: "pickList", index: 1 });
    expect(decide("2", "bar")).toBeNull();
    expect(decide("/", "rail")).toBe("search");
    expect(decide("?", "bar")).toBe("toggleKeys");
    expect(decide("/", "field")).toBeNull();
    expect(decide("?", "overlay")).toBeNull();

    expect(decide("Escape", "list")).toBe("stepBack");
    expect(decide("Escape", "rail")).toBe("focusList");
    expect(decide("Escape", "bar")).toBe("focusList");
    expect(decide("Escape", "field")).toBeNull();

    expect(decideInboxKeyAction(press("F6", { shiftKey: true }), "field")).toEqual({
      kind: "nextRegion",
      backwards: true,
    });
    expect(decide("F6", "outside")).toBeNull();
  });
});

describe("readInboxKeyPlace", () => {
  afterEach(cleanup);

  it("classifies list, pane, empty state, rail, bar, field, overlay, and outside elements", () => {
    const { baseElement } = render(
      <>
        <div className="ib">
          <div id="inbox-rail">
            <button id="rail">Mine</button>
          </div>
          <div className="ib-bar">
            <button id="bar">?</button>
            <input id="field" />
          </div>
          <div className="ib-rows">
            <div id="row" tabIndex={0} />
          </div>
          <div className="ib-empty">
            <h2 id="heading" tabIndex={-1}>
              All clear
            </h2>
          </div>
          <aside id="inbox-pane">
            <button id="pane">Take on</button>
          </aside>
          <div popover="auto" id="menu">
            <button id="pick">Pick</button>
          </div>
        </div>
        <nav>
          <button id="sidebar">Work</button>
        </nav>
      </>,
    );
    const at = (id: string): InboxKeyPlace =>
      readInboxKeyPlace(baseElement.ownerDocument.getElementById(id));
    expect(at("row")).toBe("list");
    expect(at("heading")).toBe("list");
    expect(at("pane")).toBe("list");
    expect(at("rail")).toBe("rail");
    expect(at("bar")).toBe("bar");
    expect(at("field")).toBe("field");
    expect(at("pick")).toBe("overlay");
    expect(at("sidebar")).toBe("outside");
    expect(readInboxKeyPlace(document.body)).toBe("list");
  });
});
