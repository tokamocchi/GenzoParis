import { describe, expect, it } from "vitest";

import { mockDevelopSettings } from "../api/mock";
import { GROUP_KEYS, changedGroups, unionGroups } from "./autoSyncLogic";

describe("自動同期: 変わった項目", () => {
  it("変わっていなければ null", () => {
    expect(changedGroups(mockDevelopSettings(), mockDevelopSettings())).toBeNull();
  });

  it("変わったグループだけ true（処理バージョンは見ない）", () => {
    const a = mockDevelopSettings();
    const b = mockDevelopSettings({ exposure_ev: 0.5, process_version: 1 });
    const g = changedGroups(a, b)!;
    expect(g.basic_tone).toBe(true);
    expect(GROUP_KEYS.filter((k) => g[k])).toEqual(["basic_tone"]);
  });

  it("ポイントカラーは色、フリンジ軽減はレンズ補正のグループ", () => {
    const a = mockDevelopSettings();
    const point = {
      hue: 10,
      chroma: 0.2,
      hue_shift: 5,
      saturation_shift: 0,
      luminance_shift: 0,
      hue_range: 50,
      chroma_range: 50,
    };
    expect(GROUP_KEYS.filter((k) => changedGroups(a, { ...a, point_colors: [point] })![k])).toEqual(["color"]);
    const lens = { ...a.lens, defringe: { ...a.lens.defringe, purple_amount: 30 } };
    expect(GROUP_KEYS.filter((k) => changedGroups(a, { ...a, lens })![k])).toEqual(["lens"]);
    // 欠けた配列と空の配列は同じ。
    expect(changedGroups({ ...a, retouch: undefined }, { ...a, retouch: [] })).toBeNull();
  });

  it("和", () => {
    const a = mockDevelopSettings();
    const g1 = changedGroups(a, { ...a, contrast: 10 });
    const g2 = changedGroups(a, { ...a, white_balance: { preset: "daylight" } });
    const u = unionGroups(g1, g2)!;
    expect(GROUP_KEYS.filter((k) => u[k])).toEqual(["white_balance", "basic_tone"]);
    expect(unionGroups(null, g1)).toBe(g1);
  });
});
