import { describe, expect, it } from "vitest";

import type { CaptureTime, Rating } from "../api/types";
import { captureDay, nothingToSelectText, pickIndexes, type SelectItem, selectedText } from "./selectLogic";

const cap = (utc: string | null, tz: string | null = "+09:00") =>
  ({ raw: null, offset: null, tz_source: "assumed", tz_assumed: tz, utc }) as unknown as CaptureTime;

const item = (variant_id: number, rating: number, utc: string | null): SelectItem => ({
  variant_id,
  rating: rating as Rating,
  capture: cap(utc),
});

const ITEMS = [
  item(1, 3, "2026-12-10T14:00:00Z"), // 現地 12-10 23:00
  item(2, 0, "2026-12-10T15:30:00Z"), // 現地 12-11 00:30
  item(3, 3, "2026-12-11T01:00:00Z"), // 現地 12-11 10:00
  item(4, 5, null),
];

describe("撮影日", () => {
  it("表示のタイムゾーンの日付にする", () => {
    expect(captureDay(cap("2026-12-10T15:30:00Z"))).toBe("2026-12-11");
    expect(captureDay(cap("2026-12-10T15:30:00Z", "-05:00"))).toBe("2026-12-10");
  });

  it("撮影日時が分からなければ null", () => {
    expect(captureDay(cap(null))).toBeNull();
    expect(captureDay(null)).toBeNull();
  });
});

describe("選ぶ写真", () => {
  it("選択の反転は、選んでいない写真", () => {
    expect(pickIndexes(ITEMS, { kind: "invert" }, new Set([1, 3]))).toEqual([1, 3]);
    expect(pickIndexes(ITEMS, { kind: "invert" }, new Set([1, 2, 3, 4]))).toEqual([]);
  });

  it("評価がちょうど同じ写真", () => {
    expect(pickIndexes(ITEMS, { kind: "rating", rating: 3 }, new Set())).toEqual([0, 2]);
    expect(pickIndexes(ITEMS, { kind: "rating", rating: 0 }, new Set())).toEqual([1]);
  });

  it("撮影日が同じ写真（日時の分からない写真は含めない）", () => {
    expect(pickIndexes(ITEMS, { kind: "day", day: "2026-12-11" }, new Set())).toEqual([1, 2]);
  });
});

describe("知らせの文言", () => {
  it("選んだ数を入れる", () => {
    expect(selectedText({ kind: "invert" }, 1234, false)).toBe("選択を反転しました（1,234 枚）");
    expect(selectedText({ kind: "rating", rating: 3 }, 2, false)).toBe("★3 の写真を 2 枚選びました");
    expect(selectedText({ kind: "rating", rating: 0 }, 2, true)).toBe(
      "評価なしの写真を 2 枚選びました（先頭の 10,000 件の中から）",
    );
    expect(selectedText({ kind: "day", day: "2026-12-11" }, 5, false)).toBe("2026-12-11 に撮った写真を 5 枚選びました");
  });

  it("選ぶ写真がないとき", () => {
    expect(nothingToSelectText({ kind: "invert" })).toBe("選んでいない写真がありません");
  });
});
