import { describe, expect, it } from "vitest";

import { mockDevelopSettings } from "../api/mock";
import {
  HUE_BAND_CENTERS_DEG,
  applyTarget,
  bandWeights,
  labHueDeg,
  pixelLuma,
  regionOfLuma,
  sameTargetKind,
} from "./targetLogic";

describe("ターゲット調整ツール", () => {
  it("帯の中心ではその帯だけ、間では隣の 2 つの帯（重みの和は 1）", () => {
    expect(bandWeights(HUE_BAND_CENTERS_DEG[0])).toEqual([{ band: "red", weight: 1 }]);
    const mid = bandWeights((29 + 53) / 2);
    expect(mid.map((b) => b.band)).toEqual(["red", "orange"]);
    expect(mid[0].weight).toBeCloseTo(0.5, 10);
    expect(mid[0].weight + mid[1].weight).toBeCloseTo(1, 10);
    // 最後の帯（マゼンタ 328°）と最初の帯（レッド 29°）の間は 0° をまたぐ。
    const wrap = bandWeights(10);
    expect(wrap.map((b) => b.band)).toEqual(["magenta", "red"]);
    expect(wrap[0].weight + wrap[1].weight).toBeCloseTo(1, 10);
    // t = (10 + 360 − 328) / (389 − 328) = 42 / 61、smoothstep。
    const t = 42 / 61;
    expect(wrap[1].weight).toBeCloseTo(t * t * (3 - 2 * t), 10);
  });

  it("OKLab の色相と、無彩色", () => {
    expect(labHueDeg([0.5, 0, 0.1])).toBeCloseTo(90, 10);
    expect(labHueDeg([0.5, 0.1, -0.1])).toBeCloseTo(315, 10);
    expect(labHueDeg([0.5, 0, 0])).toBeNull();
  });

  it("表示の明るさからパラメトリックの領域を決める", () => {
    expect(regionOfLuma(0.1)).toBe("shadows");
    expect(regionOfLuma(0.3)).toBe("darks");
    expect(regionOfLuma(0.6)).toBe("lights");
    expect(regionOfLuma(0.9)).toBe("highlights");
    const frame = { width: 2, height: 1, pixels: [0, 0, 0, 255, 255, 255, 255, 255] };
    // 3×3 の平均（枠の中の 2 画素）: (0 + 1) / 2。
    expect(pixelLuma(frame, 0.1, 0.5)).toBeCloseTo(0.5, 10);
    expect(pixelLuma(frame, 1.5, 0.5)).toBeNull();
  });

  it("カラーミキサー: 重みを掛けて動かし、-100〜100 に収める", () => {
    const base = mockDevelopSettings();
    const pick = { kind: "bands" as const, bands: [{ band: "red" as const, weight: 0.75 }, { band: "orange" as const, weight: 0.25 }] };
    const s = applyTarget(base, { kind: "mixer", aspect: "saturation" }, pick, 40);
    expect(s.color.mixer.red.saturation).toBe(30);
    expect(s.color.mixer.orange.saturation).toBe(10);
    expect(s.color.mixer.red.hue).toBe(0);
    expect(s.color.mixer.yellow.saturation).toBe(0);
    const max = applyTarget(base, { kind: "mixer", aspect: "saturation" }, pick, 1000);
    expect(max.color.mixer.red.saturation).toBe(100);
  });

  it("白黒ミキサーとトーンカーブ", () => {
    const base = mockDevelopSettings();
    const bands = { kind: "bands" as const, bands: [{ band: "blue" as const, weight: 1 }] };
    expect(applyTarget(base, { kind: "bw" }, bands, -20).color.black_white.mix.blue).toBe(-20);
    const region = { kind: "region" as const, region: "lights" as const };
    const s = applyTarget(base, { kind: "curve" }, region, 12.4);
    expect(s.tone_curve.parametric.lights).toBe(12);
    expect(s.tone_curve.parametric.darks).toBe(0);
    // 種類が合わない対象・変化なしは元のまま。
    expect(applyTarget(base, { kind: "curve" }, bands, 10)).toBe(base);
    expect(applyTarget(base, { kind: "curve" }, region, 0)).toBe(base);
  });

  it("対象の比較", () => {
    expect(sameTargetKind({ kind: "mixer", aspect: "hue" }, { kind: "mixer", aspect: "hue" })).toBe(true);
    expect(sameTargetKind({ kind: "mixer", aspect: "hue" }, { kind: "mixer", aspect: "saturation" })).toBe(false);
    expect(sameTargetKind({ kind: "curve" }, { kind: "bw" })).toBe(false);
    expect(sameTargetKind(null, null)).toBe(true);
  });
});
