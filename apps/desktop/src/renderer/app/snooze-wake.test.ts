import { describe, expect, it } from "vitest";
import { formatWake } from "./snooze-wake";

const NOW = new Date(2026, 11, 5, 14, 30);

describe("formatWake", () => {
  it("says Until news for a snooze with no end", () => {
    expect(formatWake(null, NOW, true)).toBe("Until news");
  });

  it("writes only the time for today", () => {
    expect(formatWake(new Date(2026, 11, 5, 18), NOW, true)).toBe("18:00");
  });

  it("names tomorrow in the shelf and the weekday in the menu", () => {
    const tomorrow = new Date(2026, 11, 6, 9);
    expect(formatWake(tomorrow, NOW, true)).toBe("Tomorrow 09:00");
    expect(formatWake(tomorrow, NOW, false)).toBe("Sun 09:00");
  });

  it("writes the weekday within the week and the date after it", () => {
    expect(formatWake(new Date(2026, 11, 7, 9), NOW, true)).toBe("Mon 09:00");
    expect(formatWake(new Date(2026, 11, 14, 9), NOW, true)).toBe("14 Dec 09:00");
  });
});
