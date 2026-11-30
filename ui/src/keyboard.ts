// キーボードのショートカット（UX-02・LIB-05）。
//
// - 入力欄（input・textarea・select・contenteditable）にフォーカスがあるときと、IME の変換中は
//   ショートカットを処理しない（日本語の入力を妨げない。UX-01）。
// - キーの書き方: "g"、"shift+g"、"mod+z"（mod は macOS で ⌘、それ以外で Ctrl）、"ArrowRight"、"Delete"、
//   "Space"。Alt（macOS の ⌥）と組み合わせた英字は、キーの位置で見る（"mod+alt+shift+e"。macOS では ⌥ を押すと
//   入る文字が変わるため）。
// - mod に使わない側の修飾キー（macOS の Control、それ以外の Windows キー・Super キー）を押したままの
//   ときは、どの割り当てにも一致させない（macOS の Control+Z を Z として扱わないように）。

import { useEffect, useRef } from "react";

export type Bindings = Record<string, (e: KeyboardEvent) => void>;

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

/** 入力欄にフォーカスがあるか。 */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const type = (el as HTMLInputElement).type;
    return !["checkbox", "radio", "range", "button", "submit", "color"].includes(type);
  }
  return el.isContentEditable;
}

/** スライダー（type=range）が値を変えるのに使うキー（フォーカスがあるときは全体のショートカットに通さない）。 */
const RANGE_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

/** スライダー（type=range）が値を変えるのに使うキーか（isTyping は range を入力欄とみなさないため）。 */
export function isRangeKey(key: string): boolean {
  return RANGE_KEYS.has(key);
}

/**
 * キーの組み合わせの文字列（"shift+mod+z" の順は mod・alt・shift・キー）。mod に使わない側の修飾キー
 * （macOS の Control、それ以外の Windows キー・Super キー）が押されているときは null（どの割り当てにも
 * 一致させない）。`mac` はテストのため（既定は実行している環境）。
 */
export function comboOf(e: KeyboardEvent, mac: boolean = IS_MAC): string | null {
  if (mac ? e.ctrlKey : e.metaKey) return null;
  const parts: string[] = [];
  const mod = mac ? e.metaKey : e.ctrlKey;
  if (mod) parts.push("mod");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  let key = e.key;
  // スペースは "Space" と書く（" " は区切りの空白と見分けられないため）。
  if (key === " ") key = "Space";
  if (key.length === 1) key = key.toLowerCase();
  // Shift で記号が変わるキー（数字）は、物理的なキーの数字で表す。
  if (e.shiftKey && /^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
  // Alt（macOS の ⌥）で文字が変わるキー（英字。⌥ + E は「´」など）は、物理的なキーの英字で表す。
  if (e.altKey && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase();
  parts.push(key);
  return parts.join("+");
}

/** 書き方を正規化する（"Mod+Shift+Z" → "mod+shift+z"）。 */
export function normalizeCombo(s: string): string {
  const parts = s.split("+").map((p) => p.trim());
  const key = parts.pop() ?? "";
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const out: string[] = [];
  if (mods.has("mod")) out.push("mod");
  if (mods.has("alt")) out.push("alt");
  if (mods.has("shift")) out.push("shift");
  out.push(key.length === 1 ? key.toLowerCase() : key);
  return out.join("+");
}

/** ショートカットを登録する（`enabled` が偽の間は無効）。 */
export function useHotkeys(bindings: Bindings, enabled = true): void {
  const ref = useRef(bindings);
  ref.current = bindings;
  useEffect(() => {
    if (!enabled) return;
    const handler = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.defaultPrevented) return;
      if (isTyping(e.target)) return;
      const combo = comboOf(e);
      if (combo === null) return;
      for (const [k, fn] of Object.entries(ref.current)) {
        if (normalizeCombo(k) === combo) {
          e.preventDefault();
          fn(e);
          return;
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [enabled]);
}

/** ショートカットの表示用の文字（mod は ⌘ / Ctrl）。 */
export function comboLabel(s: string): string {
  return normalizeCombo(s)
    .split("+")
    .map((p) => {
      if (p === "mod") return IS_MAC ? "⌘" : "Ctrl";
      if (p === "shift") return IS_MAC ? "⇧" : "Shift";
      if (p === "alt") return IS_MAC ? "⌥" : "Alt";
      if (p === "ArrowLeft") return "←";
      if (p === "ArrowRight") return "→";
      if (p === "ArrowUp") return "↑";
      if (p === "ArrowDown") return "↓";
      return p.length === 1 ? p.toUpperCase() : p;
    })
    .join(IS_MAC ? "" : "+");
}
