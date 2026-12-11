// 左右のパネルの幅と開閉（ブラウザに保存する。Tab・F7・F8 と、パネルの境目のドラッグ・クリックで変える）。

import { clampPanelWidth, PANEL_WIDTH, type PanelSide, toggledBoth } from "./layoutLogic";
import { createStore, useStore } from "./store";

export interface LayoutState {
  leftWidth: number;
  rightWidth: number;
  leftHidden: boolean;
  rightHidden: boolean;
}

const PREFIX = "genzo.layout.";

function read(key: string): string | null {
  try {
    return localStorage.getItem(PREFIX + key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(PREFIX + key, value);
  } catch {
    // 保存できなくても、このセッションでは使える。
  }
}

function loadWidth(side: PanelSide): number {
  const v = read(`${side}Width`);
  return v === null ? PANEL_WIDTH[side].default : clampPanelWidth(side, Number(v));
}

export const layoutStore = createStore<LayoutState>({
  leftWidth: loadWidth("left"),
  rightWidth: loadWidth("right"),
  leftHidden: read("leftHidden") === "1",
  rightHidden: read("rightHidden") === "1",
});

export function useLayout<T>(selector: (s: LayoutState) => T): T {
  return useStore(layoutStore, selector);
}

/** パネルの幅を変える（`persist` が偽ならドラッグの途中。保存しない）。 */
export function setPanelWidth(side: PanelSide, width: number, persist: boolean): void {
  const w = clampPanelWidth(side, width);
  layoutStore.set(side === "left" ? { leftWidth: w } : { rightWidth: w });
  if (persist) write(`${side}Width`, String(w));
}

/** パネルを隠す・出す。 */
export function setPanelHidden(side: PanelSide, hidden: boolean): void {
  layoutStore.set(side === "left" ? { leftHidden: hidden } : { rightHidden: hidden });
  write(`${side}Hidden`, hidden ? "1" : "0");
}

export function togglePanel(side: PanelSide): void {
  const s = layoutStore.get();
  setPanelHidden(side, !(side === "left" ? s.leftHidden : s.rightHidden));
}

/** 左右のパネルをまとめて隠す・出す（Tab）。 */
export function toggleBothPanels(): void {
  const s = layoutStore.get();
  const hidden = toggledBoth(s.leftHidden, s.rightHidden);
  setPanelHidden("left", hidden);
  setPanelHidden("right", hidden);
}
