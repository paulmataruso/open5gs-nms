import { describe, it, expect } from 'vitest';
import { rgbToOklab, oklabToRgb, hexToRgb, srgbToLinear, linearToSrgb } from '../heatmapRaster';

// patternWidthDeg (PlanningMap.tsx) is deliberately NOT tested: importing that
// module pulls in leaflet and its CSS, which is not worth it under jsdom.

describe('hexToRgb', () => {
  it('parses black, white and a mixed colour', () => {
    expect(hexToRgb('#000000')).toEqual([0, 0, 0]);
    expect(hexToRgb('#ffffff')).toEqual([255, 255, 255]);
    expect(hexToRgb('#1a80ff')).toEqual([26, 128, 255]);
  });
  it('is case-insensitive', () => {
    expect(hexToRgb('#FF8000')).toEqual([255, 128, 0]);
  });
  it('WITHOUT the leading # the first digit is eaten (slice(1) is unconditional)', () => {
    // Pinned so nobody feeds it an unprefixed colour thinking it works.
    expect(hexToRgb('ffffff')).toEqual([15, 255, 255]);
  });
  it('malformed input yields NaN-derived zeros rather than throwing', () => {
    expect(() => hexToRgb('#zzzzzz')).not.toThrow();
    expect(hexToRgb('#zzzzzz')).toEqual([0, 0, 0]); // NaN & 255 === 0
    expect(hexToRgb('')).toEqual([0, 0, 0]);
  });
});

describe('srgbToLinear / linearToSrgb', () => {
  it('fix the endpoints', () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 12);
    expect(linearToSrgb(0)).toBe(0);
    expect(linearToSrgb(1)).toBeCloseTo(1, 12);
  });
  it('are inverses, across both branches of the piecewise curve', () => {
    for (const c of [0.001, 0.02, 0.04, 0.05, 0.3, 0.5, 0.9]) {
      expect(linearToSrgb(srgbToLinear(c))).toBeCloseTo(c, 10);
    }
  });
  it('mid grey is darker in linear light', () => {
    expect(srgbToLinear(0.5)).toBeCloseTo(0.2140, 3);
  });
});

describe('rgbToOklab / oklabToRgb', () => {
  it('maps black and white to L=0 and L=1 with no chroma', () => {
    const [bl, ba, bb] = rgbToOklab([0, 0, 0]);
    expect(bl).toBeCloseTo(0, 6); expect(ba).toBeCloseTo(0, 6); expect(bb).toBeCloseTo(0, 6);
    const [wl, wa, wb] = rgbToOklab([255, 255, 255]);
    expect(wl).toBeCloseTo(1, 3); expect(wa).toBeCloseTo(0, 3); expect(wb).toBeCloseTo(0, 3);
  });
  // The map blends in Oklab; a lossy round trip would shift every anchor colour.
  it.each([
    [[0, 0, 0]], [[255, 255, 255]], [[128, 128, 128]],
    [[255, 0, 0]], [[0, 255, 0]], [[0, 0, 255]], [[26, 128, 255]], [[200, 150, 20]],
  ] as [[number, number, number]][])('round-trips %j', (rgb) => {
    const out = oklabToRgb(rgbToOklab(rgb));
    for (let i = 0; i < 3; i++) expect(out[i]).toBeCloseTo(rgb[i], 0);
  });
  it('clamps out-of-gamut Oklab values into 0..255', () => {
    const out = oklabToRgb([0.9, 0.4, 0.4]);
    for (const c of out) { expect(c).toBeGreaterThanOrEqual(0); expect(c).toBeLessThanOrEqual(255); }
  });
  it('midpoint of green and red is lighter than an sRGB channel average would be', () => {
    // sRGB average of green/red is (128,128,0); Oklab midpoint is brighter.
    const a = rgbToOklab([0, 255, 0]); const b = rgbToOklab([255, 0, 0]);
    const mid = oklabToRgb([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
    expect(mid[0] + mid[1]).toBeGreaterThan(256);
  });
});
