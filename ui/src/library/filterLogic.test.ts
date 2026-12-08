import { describe, expect, it } from "vitest";

import {
  activeConditionCount,
  choiceToList,
  clearConditions,
  facetOptions,
  flagOption,
  flagsFor,
  flipDirection,
  formatRangeValue,
  formatUtcOffset,
  isDateRangeReversed,
  isNumericRangeReversed,
  localDateToUtc,
  locationOption,
  locationPatch,
  moreConditionCount,
  MULTIPLE,
  normalizeText,
  NUMERIC_RANGES,
  numericRangeCount,
  parseRangeInput,
  ratingOption,
  ratingPatch,
  singleChoice,
  toggleFlag,
  toggleLabel,
  utcToLocalDate,
} from "./filterLogic";

describe("有効な条件の数", () => {
  it("フォルダは数えず、範囲の条件は 1 つに数える", () => {
    expect(activeConditionCount({})).toBe(0);
    expect(activeConditionCount({ folder_id: 3, include_subfolders: true })).toBe(0);
    expect(activeConditionCount({ text: "  " })).toBe(0);
    expect(activeConditionCount({ text: "犬" })).toBe(1);
    expect(activeConditionCount({ rating_min: 3, rating_max: 5 })).toBe(1);
    expect(
      activeConditionCount({ captured_from: "2024-01-01T00:00:00Z", captured_until: "2024-02-01T00:00:00Z" }),
    ).toBe(1);
    expect(activeConditionCount({ cameras: [], lenses: ["FE 24-70mm"] })).toBe(1);
    expect(
      activeConditionCount({ flags: [1], color_labels: [null], kind: "video", masters_only: true, keywords: [] }),
    ).toBe(4);
  });

  it("条件の解除ではフォルダの選択を残す", () => {
    expect(clearConditions({ folder_id: 7, include_subfolders: true, rating_min: 3, text: "a" })).toEqual({
      folder_id: 7,
      include_subfolders: true,
    });
    expect(clearConditions({ rating_min: 3 })).toEqual({});
  });

  it("空白だけの文字は条件なし", () => {
    expect(normalizeText("  ")).toBeNull();
    expect(normalizeText(" 夕日 ")).toBe("夕日");
  });
});

describe("評価・フラグ・カラーラベル", () => {
  it("評価の選択肢と条件を行き来する", () => {
    expect(ratingPatch(3)).toEqual({ rating_min: 3, rating_max: null });
    expect(ratingPatch(0)).toEqual({ rating_min: null, rating_max: null });
    expect(ratingOption({ rating_min: 4 })).toBe(4);
    expect(ratingOption({})).toBe(0);
    // 上限のある条件は選択肢にない。
    expect(ratingOption({ rating_min: 1, rating_max: 3 })).toBe(-1);
  });

  it("フラグの選択肢と条件を行き来する", () => {
    expect(flagsFor("all")).toBeNull();
    expect(flagsFor("not_rejected")).toEqual([0, 1]);
    expect(flagOption(null)).toBe("all");
    expect(flagOption([1, 0])).toBe("not_rejected");
    expect(flagOption([-1])).toBe("rejected");
    expect(flagOption([-1, 1])).toBeNull();
  });

  it("フラグを 1 つずつ切り替える（空・すべては条件なし。並びはライブラリの選択肢と同じ）", () => {
    expect(toggleFlag(null, 1)).toEqual([1]);
    expect(toggleFlag([1], 0)).toEqual([0, 1]);
    expect(flagOption(toggleFlag([1], 0))).toBe("not_rejected");
    expect(toggleFlag([0, 1], -1)).toBeNull();
    expect(toggleFlag([1], 1)).toBeNull();
    expect(toggleFlag([-1, 0], 0)).toEqual([-1]);
  });

  it("カラーラベルを切り替え、決まった順に並べる", () => {
    expect(toggleLabel(null, "blue")).toEqual(["blue"]);
    expect(toggleLabel(["blue"], "red")).toEqual(["red", "blue"]);
    expect(toggleLabel(["red", "blue"], null)).toEqual(["red", "blue", null]);
    expect(toggleLabel(["red"], "red")).toBeNull();
  });
});

describe("カメラ・レンズの候補", () => {
  it("候補にない選択中の値を足す", () => {
    const values = [{ value: "ILCE-7M4", count: 10 }];
    expect(facetOptions(values, ["ILCE-1"])).toEqual([
      { value: "ILCE-7M4", count: 10 },
      { value: "ILCE-1", count: 0 },
    ]);
    expect(facetOptions(values, ["ILCE-7M4"])).toEqual(values);
    expect(facetOptions([], null)).toEqual([]);
  });

  it("1 つだけ選ぶ欄の値と条件を行き来する", () => {
    expect(singleChoice(null)).toBe("");
    expect(singleChoice(["A"])).toBe("A");
    expect(singleChoice(["A", "B"])).toBe(MULTIPLE);
    expect(choiceToList("")).toBeNull();
    expect(choiceToList(MULTIPLE)).toBeNull();
    expect(choiceToList("A")).toEqual(["A"]);
  });
});

describe("撮影日の範囲", () => {
  it("現地の日付を、既定のタイムゾーンで UTC の境界にする（終了日は翌日の 0 時。含まない）", () => {
    // genzo-catalog の search.rs: captured_from は含む、captured_until は含まない。
    expect(localDateToUtc("2024-05-01", 540, false)).toBe("2024-04-30T15:00:00Z");
    expect(localDateToUtc("2024-05-01", 540, true)).toBe("2024-05-01T15:00:00Z");
    expect(localDateToUtc("2024-05-01", -300, false)).toBe("2024-05-01T05:00:00Z");
    expect(localDateToUtc("2024-12-31", 0, true)).toBe("2025-01-01T00:00:00Z");
    expect(localDateToUtc("2024-02-29", 0, true)).toBe("2024-03-01T00:00:00Z");
  });

  it("空・ありえない日付・範囲の外は null", () => {
    expect(localDateToUtc("", 540, false)).toBeNull();
    expect(localDateToUtc("2023-02-29", 0, false)).toBeNull();
    expect(localDateToUtc("2024-13-01", 0, false)).toBeNull();
    expect(localDateToUtc("2024/05/01", 0, false)).toBeNull();
    expect(localDateToUtc("9999-12-31", 0, true)).toBeNull();
    expect(localDateToUtc("9999-12-31", 0, false)).toBe("9999-12-31T00:00:00Z");
    expect(localDateToUtc("0099-01-01", 0, false)).toBe("0099-01-01T00:00:00Z");
  });

  it("UTC の境界を現地の日付に戻す", () => {
    expect(utcToLocalDate("2024-04-30T15:00:00Z", 540, false)).toBe("2024-05-01");
    expect(utcToLocalDate("2024-05-01T15:00:00Z", 540, true)).toBe("2024-05-01");
    expect(utcToLocalDate("2024-05-01T05:00:00Z", -300, false)).toBe("2024-05-01");
    expect(utcToLocalDate(null, 540, false)).toBe("");
    expect(utcToLocalDate("壊れた値", 540, false)).toBe("");
  });

  it("開始日が終了日より後かを判定する", () => {
    expect(isDateRangeReversed("2024-05-02", "2024-05-01")).toBe(true);
    expect(isDateRangeReversed("2024-05-01", "2024-05-01")).toBe(false);
    expect(isDateRangeReversed("", "2024-05-01")).toBe(false);
  });

  it("タイムゾーンの表示", () => {
    expect(formatUtcOffset(540)).toBe("UTC+09:00");
    expect(formatUtcOffset(-330)).toBe("UTC−05:30");
    expect(formatUtcOffset(0)).toBe("UTC+00:00");
  });
});

describe("並べ替え", () => {
  it("向きを逆にする", () => {
    expect(flipDirection({ key: "rating", direction: "ascending" })).toEqual({ key: "rating", direction: "descending" });
    expect(flipDirection({ key: "rating", direction: "descending" })).toEqual({ key: "rating", direction: "ascending" });
  });
});

describe("長辺の画素数・動画の長さ・フレームレート（VID-03）", () => {
  const [longEdge, duration, fps] = NUMERIC_RANGES;

  it("条件の名前は SearchFilter の欄と対応する", () => {
    expect(NUMERIC_RANGES.map((r) => [r.min, r.max])).toEqual([
      ["long_edge_min", "long_edge_max"],
      ["duration_min_s", "duration_max_s"],
      ["fps_min", "fps_max"],
    ]);
    expect(longEdge.integer).toBe(true);
    expect(duration.integer).toBe(false);
  });

  it("入力を数にする（全角の数字・桁区切りも読む。空は条件なし）", () => {
    expect(parseRangeInput("", true, longEdge.limit)).toEqual({ ok: true, value: null });
    expect(parseRangeInput("  ", true, longEdge.limit)).toEqual({ ok: true, value: null });
    expect(parseRangeInput("3840", true, longEdge.limit)).toEqual({ ok: true, value: 3840 });
    expect(parseRangeInput("３,８４０", true, longEdge.limit)).toEqual({ ok: true, value: 3840 });
    expect(parseRangeInput("29.97", false, fps.limit)).toEqual({ ok: true, value: 29.97 });
    expect(parseRangeInput("２９．９７", false, fps.limit)).toEqual({ ok: true, value: 29.97 });
    expect(parseRangeInput(".5", false, duration.limit)).toEqual({ ok: true, value: 0.5 });
    expect(parseRangeInput("10.", false, duration.limit)).toEqual({ ok: true, value: 10 });
  });

  it("負の数・整数の欄の小数・u32 を超える値・読めない文字列は受け付けない", () => {
    expect(parseRangeInput("-1", false, duration.limit).ok).toBe(false);
    expect(parseRangeInput("12.5", true, longEdge.limit).ok).toBe(false);
    expect(parseRangeInput("4294967295", true, longEdge.limit)).toEqual({ ok: true, value: 4_294_967_295 });
    expect(parseRangeInput("4294967296", true, longEdge.limit).ok).toBe(false);
    expect(parseRangeInput("1e3", false, duration.limit).ok).toBe(false);
    expect(parseRangeInput("abc", false, duration.limit).ok).toBe(false);
    expect(parseRangeInput("1.2.3", false, duration.limit).ok).toBe(false);
  });

  it("値を入力欄の文字列に戻す", () => {
    expect(formatRangeValue(null)).toBe("");
    expect(formatRangeValue(undefined)).toBe("");
    expect(formatRangeValue(3840)).toBe("3840");
    expect(formatRangeValue(29.97)).toBe("29.97");
  });

  it("下限が上限より大きいかと、指定している条件の数", () => {
    expect(isNumericRangeReversed({ fps_min: 60, fps_max: 30 }, fps)).toBe(true);
    expect(isNumericRangeReversed({ fps_min: 30, fps_max: 30 }, fps)).toBe(false);
    expect(isNumericRangeReversed({ fps_min: 60 }, fps)).toBe(false);
    expect(numericRangeCount({})).toBe(0);
    expect(numericRangeCount({ long_edge_min: 3840, duration_max_s: 10, duration_min_s: 1 })).toBe(2);
    // 有効な条件の数（全体）にも 1 つずつ数え、解除で消える。
    const f = { long_edge_min: 3840, duration_max_s: 10, fps_min: 50 };
    expect(activeConditionCount(f)).toBe(3);
    expect(clearConditions(f)).toEqual({});
  });
});

describe("位置情報（LIB-18）", () => {
  it("位置の有無の選択肢と条件", () => {
    expect(locationOption({})).toBe("all");
    expect(locationOption({ has_location: null })).toBe("all");
    expect(locationOption({ has_location: true })).toBe("located");
    expect(locationOption({ has_location: false })).toBe("unlocated");
    expect(locationPatch("all")).toEqual({ has_location: null });
    expect(locationPatch("located")).toEqual({ has_location: true });
    expect(locationPatch("unlocated")).toEqual({ has_location: false });
  });

  it("種類と撮影日は「詳しい条件」の中の条件として数える（撮影日は開始・終了を合わせて 1 つ）", () => {
    expect(moreConditionCount({})).toBe(0);
    // 種類（写真のみ・動画のみ）は帯に出しているので、「詳しい条件」の数には入れない。
    expect(moreConditionCount({ kind: "video" })).toBe(0);
    expect(moreConditionCount({ kind: null })).toBe(0);
    expect(moreConditionCount({ captured_from: "2026-05-01T00:00:00Z" })).toBe(1);
    expect(moreConditionCount({ captured_from: "2026-05-01T00:00:00Z", captured_until: "2026-05-03T00:00:00Z" })).toBe(1);
    expect(moreConditionCount({ kind: "photo", captured_until: "2026-05-03T00:00:00Z" })).toBe(1);
  });

  it("位置の有無・地図の範囲を 1 つずつ数え、解除で消える", () => {
    const f = { has_location: false, location_bounds: { south: 35, west: 139, north: 36, east: 140 } };
    expect(activeConditionCount(f)).toBe(2);
    // 「詳しい条件」に入るのは位置の有無だけ（地図の範囲は札で示す）。
    expect(moreConditionCount(f)).toBe(1);
    expect(moreConditionCount({ has_location: null })).toBe(0);
    expect(clearConditions({ ...f, folder_id: 2, include_subfolders: false })).toEqual({
      folder_id: 2,
      include_subfolders: false,
    });
  });
});
