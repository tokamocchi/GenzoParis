// 選別の印（評価・フラグ・カラーラベル。LIB-04・05）の計算と、取り消し・やり直しの履歴（DOM・コアを使わない
// 純粋な計算。書き込みは state/app.ts）。
//
// - 印を変える前に、コアから今の値を読む（variant_marks）。変わった写真だけを「変更」（MarkEdit）として履歴に
//   積み、Ctrl / ⌘ + Z で前の値に、Ctrl / ⌘ + Shift + Z（Ctrl / ⌘ + Y）で後の値に書き戻す。
// - 履歴はこの画面のメモリにだけ持つ（アプリを閉じる・別のカタログを開くと消える）。MAX_MARK_UNDO 件まで。
// - 評価の上げ下げ（]・[）は、写真ごとに今の評価から 1 つ動かす（★5 より上・★0 より下には動かない）。

import type { ColorLabel, Flag, Rating, VariantId, VariantMarks } from "../api/types";

export type MarkKind = "rating" | "flag" | "color_label";

/** 印の値（評価・フラグ・カラーラベル。ラベルなしは null）。 */
export type MarkValue = Rating | Flag | ColorLabel | null;

/** 印の変更（変わった写真だけ。前の値と後の値）。 */
export interface MarkEdit {
  kind: MarkKind;
  before: Map<VariantId, MarkValue>;
  after: Map<VariantId, MarkValue>;
}

/** 履歴に覚える変更の数の上限（**仮置き**: 100）。 */
export const MAX_MARK_UNDO = 100;

/** 利用者に見せる印の名前。 */
export const MARK_LABEL: Record<MarkKind, string> = { rating: "評価", flag: "フラグ", color_label: "カラーラベル" };

/** 写真の印のうち、`kind` の値。 */
export function markOf(m: VariantMarks, kind: MarkKind): MarkValue {
  return kind === "rating" ? m.rating : kind === "flag" ? m.flag : m.color_label;
}

/**
 * 今の印 `marks` を `next` の値にする変更（値が変わる写真だけ。同じ写真は 1 回だけ）。どの写真も変わらなければ
 * null（履歴に積まない）。
 */
export function editOf(kind: MarkKind, marks: readonly VariantMarks[], next: (m: VariantMarks) => MarkValue): MarkEdit | null {
  const before = new Map<VariantId, MarkValue>();
  const after = new Map<VariantId, MarkValue>();
  for (const m of marks) {
    if (before.has(m.variant_id)) continue;
    const from = markOf(m, kind);
    const to = next(m);
    if (from === to) continue;
    before.set(m.variant_id, from);
    after.set(m.variant_id, to);
  }
  return before.size > 0 ? { kind, before, after } : null;
}

/** 変更のうち、写真 `ids` の分だけ（途中まで書けた変更を履歴に積むため）。1 枚もなければ null。 */
export function partOf(edit: MarkEdit, ids: readonly VariantId[]): MarkEdit | null {
  const before = new Map<VariantId, MarkValue>();
  const after = new Map<VariantId, MarkValue>();
  for (const id of ids) {
    if (!edit.before.has(id)) continue;
    before.set(id, edit.before.get(id) as MarkValue);
    after.set(id, edit.after.get(id) as MarkValue);
  }
  return before.size > 0 ? { kind: edit.kind, before, after } : null;
}

/** 変更を、写真 `ids` の分と残りに分ける（どちらも、1 枚もなければ null）。 */
export function splitEdit(edit: MarkEdit, ids: readonly VariantId[]): [MarkEdit | null, MarkEdit | null] {
  const taken = new Set(ids);
  return [partOf(edit, ids), partOf(edit, [...edit.before.keys()].filter((id) => !taken.has(id)))];
}

/** 値ごとに写真をまとめる（同じ値の写真を 1 回の書き込みにする。値が最初に出た順）。 */
export function groupByValue(values: ReadonlyMap<VariantId, MarkValue>): { value: MarkValue; ids: VariantId[] }[] {
  const groups = new Map<MarkValue, VariantId[]>();
  for (const [id, value] of values) {
    const g = groups.get(value);
    if (g) g.push(id);
    else groups.set(value, [id]);
  }
  return [...groups].map(([value, ids]) => ({ value, ids }));
}

/** 評価を `delta` だけ動かす（★0〜5 の外には動かない）。 */
export function steppedRating(rating: Rating, delta: 1 | -1): Rating {
  return Math.max(0, Math.min(5, rating + delta)) as Rating;
}

/** 取り消し・やり直しの履歴。 */
export class MarkHistory {
  private done: MarkEdit[] = [];
  private undone: MarkEdit[] = [];

  constructor(private readonly max = MAX_MARK_UNDO) {}

  /** 新しい変更を積む（やり直しの分は捨てる）。 */
  push(edit: MarkEdit): void {
    this.done.push(edit);
    if (this.done.length > this.max) this.done.shift();
    this.undone = [];
  }

  /** 取り消す変更（なければ undefined）。書き戻せたら `settle` に渡す。 */
  peekUndo(): MarkEdit | undefined {
    return this.done[this.done.length - 1];
  }

  /** やり直す変更（なければ undefined）。 */
  peekRedo(): MarkEdit | undefined {
    return this.undone[this.undone.length - 1];
  }

  /** 取り消しを書き戻せた: やり直しの側へ移す。 */
  settleUndo(edit: MarkEdit): void {
    if (this.done[this.done.length - 1] !== edit) return;
    this.done.pop();
    this.undone.push(edit);
  }

  /** やり直しを書き戻せた: 取り消しの側へ戻す。 */
  settleRedo(edit: MarkEdit): void {
    if (this.undone[this.undone.length - 1] !== edit) return;
    this.undone.pop();
    this.done.push(edit);
  }

  /**
   * 取り消しが途中で失敗した（値ごとの書き込みは別々なので）: 書き戻せた写真 `ids` の分をやり直しの側へ移し、
   * 残りを取り消しの側に残す（書けた分も書けなかった分も、後で戻せる・やり直せるように）。
   */
  settleUndoPart(edit: MarkEdit, ids: readonly VariantId[]): void {
    if (this.done[this.done.length - 1] !== edit) return;
    const [part, rest] = splitEdit(edit, ids);
    if (!part) return;
    this.done.pop();
    if (rest) this.done.push(rest);
    this.undone.push(part);
  }

  /** やり直しが途中で失敗した: 書けた写真 `ids` の分を取り消しの側へ戻し、残りをやり直しの側に残す。 */
  settleRedoPart(edit: MarkEdit, ids: readonly VariantId[]): void {
    if (this.undone[this.undone.length - 1] !== edit) return;
    const [part, rest] = splitEdit(edit, ids);
    if (!part) return;
    this.undone.pop();
    if (rest) this.undone.push(rest);
    this.done.push(part);
  }

  clear(): void {
    this.done = [];
    this.undone = [];
  }
}
