import { describe, expect, it } from "vitest";

import type { VariantMarks } from "../api/types";
import { MarkHistory, editOf, groupByValue, steppedRating } from "./markLogic";

const mark = (variant_id: number, rating: number, flag = 0, color_label: string | null = null) =>
  ({ variant_id, rating, flag, color_label }) as VariantMarks;

describe("選別の印の変更（editOf）", () => {
  it("値が変わる写真だけを覚える（同じ写真は 1 回）", () => {
    const e = editOf("rating", [mark(1, 2), mark(2, 4), mark(1, 2), mark(3, 0)], () => 4);
    expect(e).not.toBeNull();
    expect([...e!.before]).toEqual([
      [1, 2],
      [3, 0],
    ]);
    expect([...e!.after]).toEqual([
      [1, 4],
      [3, 4],
    ]);
  });

  it("どの写真も変わらなければ null", () => {
    expect(editOf("flag", [mark(1, 0, 1), mark(2, 3, 1)], () => 1)).toBeNull();
    expect(editOf("color_label", [], () => "red")).toBeNull();
  });

  it("評価の上げ下げは写真ごとに 1 つ動かし、端では動かない", () => {
    expect(steppedRating(4, 1)).toBe(5);
    expect(steppedRating(5, 1)).toBe(5);
    expect(steppedRating(0, -1)).toBe(0);
    const e = editOf("rating", [mark(1, 5), mark(2, 3), mark(3, 4)], (m) => steppedRating(m.rating, 1));
    expect([...e!.after]).toEqual([
      [2, 4],
      [3, 5],
    ]);
  });
});

describe("値ごとのまとめ（groupByValue）", () => {
  it("同じ値の写真を 1 つにまとめる（ラベルなしの null も 1 つの値）", () => {
    const values = new Map<number, string | null>([
      [1, "red"],
      [2, null],
      [3, "red"],
      [4, null],
    ]);
    expect(groupByValue(values as never)).toEqual([
      { value: "red", ids: [1, 3] },
      { value: null, ids: [2, 4] },
    ]);
  });
});

describe("取り消し・やり直しの履歴（MarkHistory）", () => {
  const edit = (id: number) => editOf("rating", [mark(id, 0)], () => 3)!;

  it("取り消した変更はやり直しへ移り、新しい変更でやり直しは消える", () => {
    const h = new MarkHistory();
    const a = edit(1);
    const b = edit(2);
    h.push(a);
    h.push(b);
    expect(h.peekUndo()).toBe(b);
    h.settleUndo(b);
    expect(h.peekUndo()).toBe(a);
    expect(h.peekRedo()).toBe(b);
    h.settleRedo(b);
    expect(h.peekUndo()).toBe(b);
    expect(h.peekRedo()).toBeUndefined();
    h.settleUndo(b);
    h.push(edit(3));
    expect(h.peekRedo()).toBeUndefined();
  });

  it("途中まで書けた取り消し・やり直しは、書けた分と残りに分ける", () => {
    const h = new MarkHistory();
    const e = editOf("rating", [mark(1, 1), mark(2, 2)], (m) => (m.rating + 1) as never)!;
    h.push(e);
    // 取り消し: 写真 1 だけ書き戻せた。
    h.settleUndoPart(e, [1]);
    expect([...h.peekUndo()!.before]).toEqual([[2, 2]]);
    expect([...h.peekRedo()!.after]).toEqual([[1, 2]]);
    // やり直し: 書けた写真がなければ、そのまま。
    const redo = h.peekRedo()!;
    h.settleRedoPart(redo, []);
    expect(h.peekRedo()).toBe(redo);
    // すべて書けた分を渡したら、残りは作らない。
    h.settleRedoPart(redo, [1]);
    expect(h.peekRedo()).toBeUndefined();
    expect([...h.peekUndo()!.after]).toEqual([[1, 2]]);
  });

  it("上限を超えたら古い変更から捨てる", () => {
    const h = new MarkHistory(2);
    const [a, b, c] = [edit(1), edit(2), edit(3)];
    h.push(a);
    h.push(b);
    h.push(c);
    h.settleUndo(c);
    h.settleUndo(b);
    expect(h.peekUndo()).toBeUndefined();
  });
});
