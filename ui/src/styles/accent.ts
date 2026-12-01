// 差し色（設定の「表示」で選ぶ。ボタン・チェック・選択中の表示などの小さな部品の色）。
//
// - 色の値は styles/base.css にある（:root の既定が緑。ほかは :root[data-accent="…"] で差し替える）。ここでは
//   選んだ色を <html> の data-accent に書き、この PC のブラウザーの保存領域（localStorage）に覚える（保存
//   できなくても、その起動の間は使える。カタログには保存しない）。
// - 「白」は、差し色を入れる前の見た目（強調は白、星も白）。

import { createStore, useStore } from "../state/store";

/** 選べる差し色（`color` は設定の見本の色。base.css の --accent-main と同じ値）。 */
export const ACCENTS = [
  { id: "neutral", label: "白", color: "#ededed" },
  { id: "teal", label: "緑", color: "#459e91" },
  { id: "blue", label: "青", color: "#4583b5" },
  { id: "yellow", label: "黄", color: "#c8a53a" },
  { id: "red", label: "赤", color: "#c4574f" },
  { id: "purple", label: "紫", color: "#8669bd" },
] as const;

export type AccentId = (typeof ACCENTS)[number]["id"];

export const DEFAULT_ACCENT: AccentId = "teal";

const KEY = "genzo.view.accent";

/** 保存した値を読む（知らない値・保存がないときは既定）。 */
export function parseAccent(value: string | null | undefined): AccentId {
  return ACCENTS.find((a) => a.id === value)?.id ?? DEFAULT_ACCENT;
}

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function apply(id: AccentId): void {
  if (typeof document !== "undefined") document.documentElement.dataset.accent = id;
}

export const accentStore = createStore<{ accent: AccentId }>({
  accent: typeof localStorage === "undefined" ? DEFAULT_ACCENT : parseAccent(read()),
});
apply(accentStore.get().accent);

export function useAccent(): AccentId {
  return useStore(accentStore, (s) => s.accent);
}

export function setAccent(id: AccentId): void {
  accentStore.set({ accent: id });
  apply(id);
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // 保存できなくても、この起動の間は使える。
  }
}
