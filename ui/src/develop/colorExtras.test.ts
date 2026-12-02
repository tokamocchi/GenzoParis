import { describe, expect, it } from "vitest";

import { mockDevelopSettings } from "../api/mock";
import { MAX_POINT_COLORS } from "../api/types";
import {
  addPointColor,
  calibrationIsNeutral,
  calibrationOf,
  defringeIsDefault,
  defringeOf,
  needsUpgrade,
  pointColorCss,
  pointColorFromPick,
  pointColorsOf,
  removePointColor,
  resetCalibration,
  withCalibration,
  withDefringe,
  withPointColor,
} from "./colorExtrasLogic";

describe("ポイントカラー", () => {
  it("スポイトの色（OKLab）から、色相（度）と C / L の見本を作る", () => {
    const p = pointColorFromPick({ x: 0.5, y: 0.5, lab: [0.5, 0, 0.1] });
    expect(p).not.toBeNull();
    expect(p!.hue).toBeCloseTo(90, 5);
    expect(p!.chroma).toBeCloseTo(0.2, 5);
    expect(p!.hue_range).toBe(50);
    // 負の色相は 0〜360 に直す。
    expect(pointColorFromPick({ x: 0, y: 0, lab: [0.5, 0.1, -0.1] })!.hue).toBeCloseTo(315, 5);
    // 彩度は上限 2 に収める。
    expect(pointColorFromPick({ x: 0, y: 0, lab: [0.01, 0.1, 0] })!.chroma).toBe(2);
  });

  it("無彩色は見本にできない", () => {
    expect(pointColorFromPick({ x: 0, y: 0, lab: [0.5, 0, 0] })).toBeNull();
  });

  it("足す・変える・除く。上限を超えて足さない", () => {
    const p = pointColorFromPick({ x: 0, y: 0, lab: [0.5, 0.1, 0] })!;
    let s = mockDevelopSettings();
    expect(pointColorsOf(s)).toEqual([]);
    s = addPointColor(s, p);
    s = withPointColor(s, 0, { hue_shift: 30 });
    expect(pointColorsOf(s)[0].hue_shift).toBe(30);
    for (let i = 0; i < MAX_POINT_COLORS + 3; i++) s = addPointColor(s, p);
    expect(pointColorsOf(s)).toHaveLength(MAX_POINT_COLORS);
    s = removePointColor(s, 0);
    expect(pointColorsOf(s)).toHaveLength(MAX_POINT_COLORS - 1);
    expect(pointColorsOf(s)[0].hue_shift).toBe(0);
    expect(removePointColor(s, 99)).toBe(s);
  });

  it("印の色は oklch で、色相の移動を足せる", () => {
    const p = pointColorFromPick({ x: 0, y: 0, lab: [0.5, 0.1, 0] })!;
    expect(pointColorCss(p)).toBe("oklch(0.7 0.140 0.0)");
    expect(pointColorCss(p, -30)).toBe("oklch(0.7 0.140 330.0)");
  });
});

describe("カメラキャリブレーション", () => {
  it("欠けていれば既定（何もしない）。変えて、戻せる", () => {
    const base = mockDevelopSettings();
    const old = { ...base, color: { ...base.color, calibration: undefined } } as unknown as typeof base;
    expect(calibrationIsNeutral(calibrationOf(old))).toBe(true);
    const s = withCalibration(old, { red_hue: 20 });
    expect(calibrationOf(s).red_hue).toBe(20);
    expect(calibrationOf(s).blue_saturation).toBe(0);
    expect(s.color.saturation).toBe(base.color.saturation);
    expect(calibrationIsNeutral(calibrationOf(resetCalibration(s)))).toBe(true);
  });
});

describe("フリンジ軽減", () => {
  it("欠けていれば既定。色相の範囲は始め ≤ 終わりを保つ", () => {
    const base = mockDevelopSettings();
    const old = { ...base, lens: { ...base.lens, defringe: undefined } } as unknown as typeof base;
    expect(defringeIsDefault(defringeOf(old))).toBe(true);
    let s = withDefringe(old, "purple_amount", 40);
    expect(defringeOf(s).purple_amount).toBe(40);
    expect(defringeIsDefault(defringeOf(s))).toBe(false);
    s = withDefringe(s, "purple_hue_min", 340);
    expect(defringeOf(s).purple_hue_max).toBe(340);
    s = withDefringe(s, "green_hue_max", 50);
    expect(defringeOf(s).green_hue_min).toBe(50);
    expect(s.lens.distortion).toBe(base.lens.distortion);
  });

  it("処理バージョン 1 では更新が要る", () => {
    expect(needsUpgrade(mockDevelopSettings({ process_version: 1 }))).toBe(true);
    expect(needsUpgrade(mockDevelopSettings())).toBe(false);
  });
});
