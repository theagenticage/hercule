import { describe, expect, it } from "vitest";
import type { ProbeColour } from "../src/renderer/specimens/ui-probe-types.ts";
import {
  blendOver,
  computeApcaContrast,
  computeOklchLightness,
  computeWcagContrast,
  mixColours,
  packColour,
  unpackColour,
} from "./ui-colour.ts";

const BLACK: ProbeColour = [0, 0, 0, 1];
const WHITE: ProbeColour = [255, 255, 255, 1];
const GREY_888: ProbeColour = [136, 136, 136, 1];
const HALF_BLACK: ProbeColour = [0, 0, 0, 0.5];

// The expected values below were measured with colorjs.io 0.7.1 (contrastAPCA,
// contrastWCAG21 and the OKLCH conversion), an independent implementation, to
// pin the maths of ui-colour.ts. The library is not a dependency: it pulls the
// DOM type library into the Node typecheck.

describe("contrast and lightness math", () => {
  it("computes WCAG 2.1 contrast symmetrically and rejects non-opaque colours", () => {
    expect(computeWcagContrast(BLACK, WHITE)).toBeCloseTo(21, 5);
    expect(computeWcagContrast(WHITE, BLACK)).toBeCloseTo(21, 5);
    expect(computeWcagContrast(WHITE, WHITE)).toBeCloseTo(1, 5);
    expect(() => computeWcagContrast(HALF_BLACK, WHITE)).toThrow(/opaque/);
    expect(() => computeWcagContrast(WHITE, HALF_BLACK)).toThrow(/opaque/);
  });

  it("computes signed asymmetric APCA contrast and rejects non-opaque colours", () => {
    expect(computeApcaContrast(BLACK, WHITE)).toBeCloseTo(106.04, 1);
    expect(computeApcaContrast(WHITE, BLACK)).toBeCloseTo(-107.88, 1);
    expect(computeApcaContrast(WHITE, WHITE)).toBeCloseTo(0, 5);
    expect(computeApcaContrast(GREY_888, WHITE)).toBeCloseTo(63.06, 1);
    expect(computeApcaContrast(WHITE, GREY_888)).toBeCloseTo(-68.54, 1);
    expect(() => computeApcaContrast(HALF_BLACK, WHITE)).toThrow(/text colour has alpha 0.5/);
    expect(() => computeApcaContrast(BLACK, HALF_BLACK)).toThrow(/background colour has alpha 0.5/);
  });

  it("computes OKLCH lightness and rejects non-opaque colours", () => {
    expect(computeOklchLightness(WHITE)).toBeCloseTo(1, 5);
    expect(computeOklchLightness(BLACK)).toBeCloseTo(0, 5);
    expect(computeOklchLightness([0x1a, 0x13, 0x10, 1])).toBeCloseTo(0.19447, 4);
    expect(() => computeOklchLightness(HALF_BLACK)).toThrow(/opaque/);
  });
});

describe("compositing and packing", () => {
  it("blends colours with Porter-Duff over (opaque, clear, translucent, and both clear)", () => {
    expect(blendOver(HALF_BLACK, WHITE)).toEqual([127.5, 127.5, 127.5, 1]);
    expect(blendOver(BLACK, WHITE)).toEqual(BLACK);
    expect(blendOver([0, 0, 0, 0], WHITE)).toEqual(WHITE);
    expect(blendOver([10, 20, 30, 0], [40, 50, 60, 0])).toEqual([0, 0, 0, 0]);

    const [red, green, blue, alpha] = blendOver([255, 0, 0, 0.5], [0, 0, 255, 0.5]);
    expect(alpha).toBeCloseTo(0.75, 10);
    expect(red).toBeCloseTo(170, 10);
    expect(green).toBeCloseTo(0, 10);
    expect(blue).toBeCloseTo(85, 10);
  });

  it("mixes colours linearly across channels and matches flat alpha compositing", () => {
    expect(mixColours(BLACK, WHITE, 1)).toEqual(BLACK);
    expect(mixColours(BLACK, WHITE, 0)).toEqual(WHITE);
    expect(mixColours([200, 100, 0, 1], [0, 100, 200, 0], 0.25)).toEqual([50, 100, 150, 0.25]);

    const text: ProbeColour = [240, 230, 220, 1];
    const background: ProbeColour = [26, 19, 16, 1];
    const mixed = mixColours(text, background, 0.4);
    const blended = blendOver([text[0], text[1], text[2], 0.4], background);
    for (const index of [0, 1, 2, 3] as const) {
      expect(mixed[index]).toBeCloseTo(blended[index], 10);
    }
  });

  it("packs/unpacks 0xRRGGBBAA with rounding and round-trips all alpha values", () => {
    expect(packColour([0x12, 0x34, 0x56, 1])).toBe(0x123456ff);
    expect(packColour([255, 255, 255, 1])).toBe(0xffffffff);
    expect(packColour([0, 0, 0, 0])).toBe(0);
    expect(unpackColour(Buffer.from([0x12, 0x34, 0x56, 0x80]).readUInt32BE(0))).toEqual([
      0x12,
      0x34,
      0x56,
      0x80 / 255,
    ]);
    expect(packColour([0.4, 127.5, 254.6, 0.5])).toBe(
      0x00 * 2 ** 24 + 0x80 * 2 ** 16 + 0xff * 2 ** 8 + 0x80,
    );
    for (let alpha = 0; alpha <= 255; alpha++) {
      const colour: ProbeColour = [alpha, 255 - alpha, (alpha * 7) % 256, alpha / 255];
      expect(unpackColour(packColour(colour))).toEqual(colour);
    }
  });
});
