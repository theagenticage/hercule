import { beforeEach, describe, expect, it } from "vitest";
import { readThreadOpens, recordThreadOpen } from "./recent-threads";

const URL_A = "http://127.0.0.1:4937";
const URL_B = "http://127.0.0.1:5000";

beforeEach(() => {
  localStorage.clear();
});

describe("recent threads", () => {
  it("reads nothing before a thread was opened", () => {
    expect([...readThreadOpens(URL_A)]).toEqual([]);
  });

  it("lists the threads newest first, with the time each was last opened", () => {
    recordThreadOpen(URL_A, "one", 100);
    recordThreadOpen(URL_A, "two", 200);
    recordThreadOpen(URL_A, "three", 300);
    expect([...readThreadOpens(URL_A)]).toEqual([
      ["three", 300],
      ["two", 200],
      ["one", 100],
    ]);
  });

  it("moves a thread opened again to the front, once, with its new time", () => {
    recordThreadOpen(URL_A, "one", 100);
    recordThreadOpen(URL_A, "two", 200);
    recordThreadOpen(URL_A, "one", 300);
    expect([...readThreadOpens(URL_A)]).toEqual([
      ["one", 300],
      ["two", 200],
    ]);
  });

  it("keeps the 50 threads opened last", () => {
    for (let index = 0; index < 55; index += 1) recordThreadOpen(URL_A, `s${index}`, index);
    const opens = [...readThreadOpens(URL_A)];
    expect(opens).toHaveLength(50);
    expect(opens[0]).toEqual(["s54", 54]);
    expect(opens.at(-1)).toEqual(["s5", 5]);
  });

  it("keeps a list for each controller", () => {
    recordThreadOpen(URL_A, "one", 100);
    recordThreadOpen(URL_B, "two", 200);
    expect([...readThreadOpens(URL_A)]).toEqual([["one", 100]]);
    expect([...readThreadOpens(URL_B)]).toEqual([["two", 200]]);
  });

  it("reads an empty list from text that is not JSON, and starts a new one on the next open", () => {
    localStorage.setItem(`recent-threads:${URL_A}`, "{not json");
    expect([...readThreadOpens(URL_A)]).toEqual([]);
    recordThreadOpen(URL_A, "one", 100);
    expect([...readThreadOpens(URL_A)]).toEqual([["one", 100]]);
  });

  it("skips the entries that are not a session id with a time", () => {
    localStorage.setItem(
      `recent-threads:${URL_A}`,
      JSON.stringify([
        ["one", 100],
        "bad",
        [1, 2],
        ["two", "soon"],
        ["three", null],
        ["four", 400],
      ]),
    );
    expect([...readThreadOpens(URL_A)]).toEqual([
      ["one", 100],
      ["four", 400],
    ]);
  });

  it("reads an empty list from JSON that is not a list", () => {
    localStorage.setItem(`recent-threads:${URL_A}`, '{"one":100}');
    expect([...readThreadOpens(URL_A)]).toEqual([]);
  });
});
