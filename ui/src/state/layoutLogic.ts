// 左右のパネルの幅と開閉（画面に依らない部分）。

export type PanelSide = "left" | "right";

/** パネルの幅の範囲と既定（px。既定は styles/base.css の --left-w・--panel-w と同じ）。 */
export const PANEL_WIDTH: Record<PanelSide, { min: number; max: number; default: number }> = {
  left: { min: 180, max: 480, default: 240 },
  right: { min: 240, max: 520, default: 300 },
};

/** 幅を範囲に収める（数でなければ既定）。 */
export function clampPanelWidth(side: PanelSide, width: number): number {
  const r = PANEL_WIDTH[side];
  if (!Number.isFinite(width)) return r.default;
  return Math.round(Math.min(r.max, Math.max(r.min, width)));
}

/**
 * 境目をドラッグしたときの幅: 左のパネルは右へ動かすと広く、右のパネルは左へ動かすと広くなる（`dx` は押した所
 * からの横の移動。右が正）。
 */
export function draggedPanelWidth(side: PanelSide, startWidth: number, dx: number): number {
  return clampPanelWidth(side, startWidth + (side === "left" ? dx : -dx));
}

/** Tab での開閉: どちらかが出ていれば両方を隠し、両方とも隠れていれば両方を出す。 */
export function toggledBoth(leftHidden: boolean, rightHidden: boolean): boolean {
  return !(leftHidden && rightHidden);
}
