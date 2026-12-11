// 選択の操作（選択の反転・同じ評価の写真を選ぶ・同じ撮影日の写真を選ぶ）の、画面に依らない部分。
//
// 対象は、表示中の検索結果の先頭から上限（state/app.ts の selectAll と同じ 10,000 件）までの写真。

import type { CaptureTime, Rating, VariantId } from "../api/types";
import { formatCaptureTime } from "../format";

/** 選び方。 */
export type SelectRule =
  | { kind: "invert" }
  /** 評価がちょうど同じ写真。 */
  | { kind: "rating"; rating: Rating }
  /** 撮影日（表示のタイムゾーンの日付。"2026-12-11"）が同じ写真。 */
  | { kind: "day"; day: string };

/** 選ぶのに見る項目。 */
export interface SelectItem {
  variant_id: VariantId;
  rating: Rating;
  capture: CaptureTime;
}

/** 撮影日（表示のタイムゾーンの日付。"2026-12-11"）。撮影日時が分からなければ null。 */
export function captureDay(c: CaptureTime | null | undefined): string | null {
  if (!c || !c.utc) return null;
  return formatCaptureTime(c).slice(0, 10);
}

/** `rule` で選ぶ写真の、`items` の中の位置（順はそのまま）。`selected` は今の選択（反転に使う）。 */
export function pickIndexes(items: readonly SelectItem[], rule: SelectRule, selected: ReadonlySet<VariantId>): number[] {
  const out: number[] = [];
  items.forEach((v, i) => {
    const hit =
      rule.kind === "invert"
        ? !selected.has(v.variant_id)
        : rule.kind === "rating"
          ? v.rating === rule.rating
          : captureDay(v.capture) === rule.day;
    if (hit) out.push(i);
  });
  return out;
}

/** 選んだ後の知らせ（"★3 の写真を 12 枚選びました" など）。 */
export function selectedText(rule: SelectRule, count: number, capped: boolean): string {
  const n = `${count.toLocaleString("ja-JP")} 枚`;
  const tail = capped ? "（先頭の 10,000 件の中から）" : "";
  if (rule.kind === "invert") return `選択を反転しました（${n}）${tail}`;
  if (rule.kind === "rating") return `${rule.rating === 0 ? "評価なしの" : `★${rule.rating} の`}写真を ${n}選びました${tail}`;
  return `${rule.day} に撮った写真を ${n}選びました${tail}`;
}

/** 選ぶ写真がないときの知らせ。 */
export function nothingToSelectText(rule: SelectRule): string {
  if (rule.kind === "invert") return "選んでいない写真がありません";
  if (rule.kind === "rating") return "同じ評価の写真がありません";
  return "同じ撮影日の写真がありません";
}
