// ターゲット調整ツール（DEV-38）の、画面に依らない計算。
//
// 写真の上を押して上下にドラッグすると、押した点の色・明るさに当たるスライダーを動かす。
// - カラーミキサー（色相・彩度・輝度）・白黒ミキサー: 押した点の色相に近い 2 つの帯を、コアの帯の重み
//   （genzo-pipeline の finish::color。隣り合う帯の中心の間を smoothstep でつなぐ）と同じ割合で動かす。
// - トーンカーブ: 押した点の表示の明るさが入るパラメトリックの領域（シャドウ・ダーク・ライト・ハイライト）を動かす。

import { type DevelopSettings, HUE_BANDS, type HueBand, RANGES } from "../api/types";
import { type MixerAspect, fullColor } from "./colorLogic";

/** ターゲット調整ツールが動かすもの。 */
export type TargetKind = { kind: "mixer"; aspect: MixerAspect } | { kind: "bw" } | { kind: "curve" };

export type ParametricRegion = "shadows" | "darks" | "lights" | "highlights";

/** 押した点から決めた、動かす対象（帯と重み、またはカーブの領域）。 */
export type TargetPick =
  | { kind: "bands"; bands: { band: HueBand; weight: number }[] }
  | { kind: "region"; region: ParametricRegion };

/** 帯の中心の色相（OKLCh の度。HUE_BANDS の順。genzo-pipeline の HUE_BAND_CENTERS_DEG）。 */
export const HUE_BAND_CENTERS_DEG = [29, 53, 110, 142, 195, 264, 294, 328] as const;

/** 縦に 1 px 動かしたときのスライダーの変化（上へ動かすと増える）。 */
export const TARGET_PX_TO_VALUE = 0.5;

/** これより小さい重みの帯は動かさない（スライダーの最小の刻み 1 にも届かないことが多い）。 */
const MIN_BAND_WEIGHT = 0.05;

/**
 * 色相（OKLCh の度）に近い 2 つの帯と重み（和は 1。コアの帯の重みと同じ smoothstep）。重みが小さい帯は除く。
 */
export function bandWeights(hueDeg: number): { band: HueBand; weight: number }[] {
  const n = HUE_BAND_CENTERS_DEG.length;
  let h = ((hueDeg % 360) + 360) % 360;
  if (h < HUE_BAND_CENTERS_DEG[0]) h += 360;
  let k = 0;
  for (let i = 0; i < n; i++) if (HUE_BAND_CENTERS_DEG[i] <= h) k = i;
  const lo = HUE_BAND_CENTERS_DEG[k];
  const hi = k + 1 < n ? HUE_BAND_CENTERS_DEG[k + 1] : HUE_BAND_CENTERS_DEG[0] + 360;
  const t = Math.min(1, Math.max(0, (h - lo) / (hi - lo)));
  const s = t * t * (3 - 2 * t);
  const out = [
    { band: HUE_BANDS[k], weight: 1 - s },
    { band: HUE_BANDS[(k + 1) % n], weight: s },
  ];
  return out.filter((b) => b.weight >= MIN_BAND_WEIGHT);
}

/** OKLab の色の色相（度。0〜360）。無彩色（C がほぼ 0）なら null。 */
export function labHueDeg(lab: readonly [number, number, number]): number | null {
  const c = Math.hypot(lab[1], lab[2]);
  if (!Number.isFinite(c) || c < 1e-4) return null;
  const h = (Math.atan2(lab[2], lab[1]) * 180) / Math.PI;
  return h < 0 ? h + 360 : h;
}

/** 表示の明るさ（0〜1。sRGB の符号化のままの輝度）が入るパラメトリックの領域（4 等分）。 */
export function regionOfLuma(luma: number): ParametricRegion {
  if (luma < 0.25) return "shadows";
  if (luma < 0.5) return "darks";
  if (luma < 0.75) return "lights";
  return "highlights";
}

export const REGION_LABELS: Record<ParametricRegion, string> = {
  shadows: "シャドウ",
  darks: "ダーク",
  lights: "ライト",
  highlights: "ハイライト",
};

/** 表示の画素（RGBA。sRGB の符号化）の輝度（0〜1。Rec.709 の係数）。範囲の外なら null。 */
export function pixelLuma(
  frame: { width: number; height: number; pixels: ArrayLike<number> },
  fx: number,
  fy: number,
): number | null {
  if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1) || frame.width <= 0 || frame.height <= 0) return null;
  const x = Math.min(frame.width - 1, Math.floor(fx * frame.width));
  const y = Math.min(frame.height - 1, Math.floor(fy * frame.height));
  // 3×3 の平均（ノイズで領域が変わらないように）。
  let sum = 0;
  let count = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const px = x + dx;
      const py = y + dy;
      if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) continue;
      const i = (py * frame.width + px) * 4;
      sum += (0.2126 * frame.pixels[i] + 0.7152 * frame.pixels[i + 1] + 0.0722 * frame.pixels[i + 2]) / 255;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
}

const clampSlider = (v: number) => Math.min(RANGES.slider.max, Math.max(RANGES.slider.min, Math.round(v)));

/**
 * ドラッグを始めたときの設定 `base` から、`delta`（スライダーの値の変化。上へのドラッグで正）だけ動かした設定。
 * 帯は重みを掛けて動かす。値は -100〜100 に収め、整数に丸める。対象と種類が合わなければ `base` のまま。
 */
export function applyTarget(base: DevelopSettings, kind: TargetKind, pick: TargetPick, delta: number): DevelopSettings {
  if (kind.kind === "curve") {
    if (pick.kind !== "region") return base;
    const p = base.tone_curve.parametric;
    const v = clampSlider(p[pick.region] + delta);
    if (v === p[pick.region]) return base;
    return { ...base, tone_curve: { ...base.tone_curve, parametric: { ...p, [pick.region]: v } } };
  }
  if (pick.kind !== "bands") return base;
  const color = fullColor(base.color);
  if (kind.kind === "bw") {
    const mix = { ...color.black_white.mix };
    for (const b of pick.bands) mix[b.band] = clampSlider(color.black_white.mix[b.band] + delta * b.weight);
    return { ...base, color: { ...color, black_white: { ...color.black_white, mix } } };
  }
  const mixer = { ...color.mixer };
  for (const b of pick.bands) {
    mixer[b.band] = {
      ...color.mixer[b.band],
      [kind.aspect]: clampSlider(color.mixer[b.band][kind.aspect] + delta * b.weight),
    };
  }
  return { ...base, color: { ...color, mixer } };
}

/** 道具の説明（プレビューの下のヒント）。 */
export function targetHint(kind: TargetKind): string {
  const what =
    kind.kind === "curve"
      ? "トーンカーブ"
      : kind.kind === "bw"
        ? "白黒ミキサー"
        : `カラーミキサー（${{ hue: "色相", saturation: "彩度", luminance: "輝度" }[kind.aspect]}）`;
  return `ターゲット調整（${what}）: 押して上下にドラッグ（Esc で終わる）`;
}

export function sameTargetKind(a: TargetKind | null, b: TargetKind | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind !== "mixer" || (b.kind === "mixer" && a.aspect === b.aspect);
}
