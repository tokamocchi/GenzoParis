// ポイントカラー（DEV-36）・カメラキャリブレーション（DEV-37）・フリンジ軽減（DEV-35）の、画面に依らない計算。
//
// どれも処理バージョン 2 から使える（genzo-pipeline のステージ 13）。値の範囲と既定値は genzo-model と同じ。

import {
  type Calibration,
  type Defringe,
  type DevelopSettings,
  MAX_POINT_COLORS,
  type PickedMaskColor,
  type PointColor,
} from "../api/types";
import { defaultCalibration, fullColor } from "./colorLogic";
import { defaultDefringe, fullLens } from "./settingsLogic";

/** この 3 つの機能を使える最初の処理バージョン。 */
export const COLOR_EXTRAS_PROCESS_VERSION = 2;

/** ポイントカラーの範囲（色相・彩度）の既定値（genzo-model の PointColor::DEFAULT_RANGE）。 */
export const POINT_DEFAULT_RANGE = 50;

/** 見本の明るさの下限（C / L の計算で 0 で割らない。genzo-pipeline の POINT_L_FLOOR）。 */
const POINT_L_FLOOR = 1e-4;

/** 見本の彩度（C / L）の上限（genzo-model の ranges::POINT_CHROMA）。 */
const POINT_CHROMA_MAX = 2;

export function needsUpgrade(settings: DevelopSettings): boolean {
  return settings.process_version < COLOR_EXTRAS_PROCESS_VERSION;
}

// ---------------------------------------------------------------------------
// ポイントカラー
// ---------------------------------------------------------------------------

export function pointColorsOf(s: DevelopSettings): PointColor[] {
  return s.point_colors ?? [];
}

/**
 * スポイトで選んだ色（OKLab）から見本を作る。色相は OKLCh の度（0〜360）、彩度は C / L（露光量に依らない）。
 * 無彩色（C がほぼ 0）は色相が決まらないので null。
 */
export function pointColorFromPick(pick: PickedMaskColor): PointColor | null {
  const [l, a, b] = pick.lab;
  const c = Math.hypot(a, b);
  if (!Number.isFinite(c) || !Number.isFinite(l) || c < 1e-4) return null;
  let hue = (Math.atan2(b, a) * 180) / Math.PI;
  if (hue < 0) hue += 360;
  hue = Math.round(hue * 10) / 10;
  if (hue >= 360) hue = 0;
  const chroma = Math.min(c / Math.max(l, POINT_L_FLOOR), POINT_CHROMA_MAX);
  return {
    hue,
    chroma: Math.round(chroma * 1000) / 1000,
    hue_shift: 0,
    saturation_shift: 0,
    luminance_shift: 0,
    hue_range: POINT_DEFAULT_RANGE,
    chroma_range: POINT_DEFAULT_RANGE,
  };
}

export function canAddPointColor(s: DevelopSettings): boolean {
  return pointColorsOf(s).length < MAX_POINT_COLORS;
}

/** 見本を足す（上限に達していれば変えない）。 */
export function addPointColor(s: DevelopSettings, p: PointColor): DevelopSettings {
  if (!canAddPointColor(s)) return s;
  return { ...s, point_colors: [...pointColorsOf(s), p] };
}

export function removePointColor(s: DevelopSettings, i: number): DevelopSettings {
  const list = pointColorsOf(s);
  if (i < 0 || i >= list.length) return s;
  return { ...s, point_colors: list.filter((_, k) => k !== i) };
}

export function withPointColor(s: DevelopSettings, i: number, patch: Partial<PointColor>): DevelopSettings {
  const list = pointColorsOf(s);
  if (i < 0 || i >= list.length) return s;
  return { ...s, point_colors: list.map((p, k) => (k === i ? { ...p, ...patch } : p)) };
}

export function clearPointColors(s: DevelopSettings): DevelopSettings {
  return pointColorsOf(s).length === 0 ? s : { ...s, point_colors: [] };
}

/** 見本が何も動かしていないか（移動が 3 つとも 0）。 */
export function pointColorIsNeutral(p: PointColor): boolean {
  return p.hue_shift === 0 && p.saturation_shift === 0 && p.luminance_shift === 0;
}

/**
 * 見本の印の色（CSS の oklch）。明るさは見やすい 0.7 に固定し、彩度は画面に出せる範囲に抑える（印なので厳密な
 * 色ではない）。`hueShiftDeg` を足すと、移動した後の色相の目安になる。
 */
export function pointColorCss(p: PointColor, hueShiftDeg = 0): string {
  const l = 0.7;
  const c = Math.min(p.chroma * l, 0.25);
  const h = (((p.hue + hueShiftDeg) % 360) + 360) % 360;
  return `oklch(${l} ${c.toFixed(3)} ${h.toFixed(1)})`;
}

// ---------------------------------------------------------------------------
// カメラキャリブレーション
// ---------------------------------------------------------------------------

export type CalibrationKey = keyof Calibration;

export interface CalibrationSliderDef {
  key: CalibrationKey;
  label: string;
  group: string;
  swatch?: string;
  title: string;
}

export const CALIBRATION_SLIDERS: CalibrationSliderDef[] = [
  { key: "shadow_tint", label: "色かぶり補正", group: "シャドウ", title: "暗い部分の色かぶりを補正します（負で緑、正でマゼンタ）" },
  { key: "red_hue", label: "色相", group: "レッドの原色", swatch: "rgb(255,0,0)", title: "赤の原色の色相を動かします" },
  { key: "red_saturation", label: "彩度", group: "レッドの原色", swatch: "rgb(255,0,0)", title: "赤の原色の彩度を変えます" },
  { key: "green_hue", label: "色相", group: "グリーンの原色", swatch: "rgb(0,200,0)", title: "緑の原色の色相を動かします" },
  { key: "green_saturation", label: "彩度", group: "グリーンの原色", swatch: "rgb(0,200,0)", title: "緑の原色の彩度を変えます" },
  { key: "blue_hue", label: "色相", group: "ブルーの原色", swatch: "rgb(40,80,255)", title: "青の原色の色相を動かします" },
  { key: "blue_saturation", label: "彩度", group: "ブルーの原色", swatch: "rgb(40,80,255)", title: "青の原色の彩度を変えます" },
];

export function calibrationOf(s: DevelopSettings): Calibration {
  return fullColor(s.color).calibration;
}

export function calibrationIsNeutral(c: Calibration): boolean {
  return Object.values(c).every((v) => v === 0);
}

export function withCalibration(s: DevelopSettings, patch: Partial<Calibration>): DevelopSettings {
  const color = fullColor(s.color);
  return { ...s, color: { ...color, calibration: { ...color.calibration, ...patch } } };
}

export function resetCalibration(s: DevelopSettings): DevelopSettings {
  return withCalibration(s, defaultCalibration());
}

// ---------------------------------------------------------------------------
// フリンジ軽減
// ---------------------------------------------------------------------------

export type DefringeKey = keyof Defringe;

export interface DefringeSliderDef {
  key: DefringeKey;
  label: string;
  max: number;
  title: string;
}

export const DEFRINGE_SLIDERS: DefringeSliderDef[] = [
  { key: "purple_amount", label: "紫の量", max: 100, title: "輪郭の紫のにじみ（フリンジ）を消す量" },
  { key: "purple_hue_min", label: "紫の色相 始め", max: 360, title: "紫のフリンジとして扱う色相の範囲の始め（色相環の度）" },
  { key: "purple_hue_max", label: "紫の色相 終わり", max: 360, title: "紫のフリンジとして扱う色相の範囲の終わり（色相環の度）" },
  { key: "green_amount", label: "緑の量", max: 100, title: "輪郭の緑のにじみ（フリンジ）を消す量" },
  { key: "green_hue_min", label: "緑の色相 始め", max: 360, title: "緑のフリンジとして扱う色相の範囲の始め（色相環の度）" },
  { key: "green_hue_max", label: "緑の色相 終わり", max: 360, title: "緑のフリンジとして扱う色相の範囲の終わり（色相環の度）" },
];

export function defringeOf(s: DevelopSettings): Defringe {
  return fullLens(s.lens).defringe;
}

/**
 * フリンジ軽減の値を変える。色相の範囲は始め ≤ 終わりを保つ（始めを終わりより大きくしたら終わりも動かす。逆も同じ。
 * コアの normalize は入れ替えるが、ドラッグ中に値が跳ばないように画面でそろえる）。
 */
export function withDefringe(s: DevelopSettings, key: DefringeKey, value: number): DevelopSettings {
  const lens = fullLens(s.lens);
  const d = { ...lens.defringe, [key]: value };
  for (const name of ["purple", "green"] as const) {
    const lo = `${name}_hue_min` as const;
    const hi = `${name}_hue_max` as const;
    if (d[lo] > d[hi]) {
      if (key === lo) d[hi] = d[lo];
      else d[lo] = d[hi];
    }
  }
  return { ...s, lens: { ...lens, defringe: d } };
}

export function defringeIsDefault(d: Defringe): boolean {
  const def = defaultDefringe();
  return (Object.keys(def) as DefringeKey[]).every((k) => d[k] === def[k]);
}
