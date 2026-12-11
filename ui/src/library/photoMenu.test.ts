import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MenuEntry, MenuItem } from "../components/Menu";

const runPhotoMenu = vi.fn(async () => {});
vi.mock("../state/stacks", () => ({ runPhotoMenu: (...a: unknown[]) => runPhotoMenu(...(a as [])) }));

const { filterMenu, photoMenuItems, ratingLabel, selectionMenu } = await import("./photoMenu");

/** 一番上の段とサブメニューの中から、文言で項目を探す。 */
function find(entries: MenuEntry[], label: string): MenuItem {
  for (const e of entries) {
    if (e === "separator") continue;
    if ("items" in e) {
      const hit = e.items.find((i): i is MenuItem => i !== "separator" && i.label === label);
      if (hit) return hit;
    } else if (e.label === label) return e;
  }
  throw new Error(`no item: ${label}`);
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("photoMenuItems", () => {
  beforeEach(() => runPhotoMenu.mockClear());

  it("削除などの写真の操作を出し、選ぶと runPhotoMenu で実行する", async () => {
    const del = find(photoMenuItems({ targets: 1 }), "削除…");
    expect(del.disabled).toBe(false);
    expect(del.danger).toBe(true);
    del.onSelect();
    await flush();
    expect(runPhotoMenu).toHaveBeenCalledWith("delete");
  });

  it("before が false なら実行しない・true なら実行する", async () => {
    const before = vi.fn(async () => false);
    find(photoMenuItems({ targets: 1, before }), "削除…").onSelect();
    await flush();
    expect(before).toHaveBeenCalledTimes(1);
    expect(runPhotoMenu).not.toHaveBeenCalled();

    before.mockImplementation(async () => true);
    find(photoMenuItems({ targets: 1, before }), "書き出し…").onSelect();
    await flush();
    expect(runPhotoMenu).toHaveBeenCalledWith("export");
  });

  it("対象が 1 枚ならスタックにまとめられない", () => {
    expect(find(photoMenuItems({ targets: 1 }), "スタックにまとめる").disabled).toBe(true);
    expect(find(photoMenuItems({ targets: 2 }), "スタックにまとめる").disabled).toBe(false);
  });

  it("評価・フラグ・カラーラベルを、キーを添えたサブメニューで出す", () => {
    const items = photoMenuItems({ targets: 1 });
    expect(find(items, "★★★").hint).toBe("3");
    expect(find(items, "評価なし").hint).toBe("0");
    expect(find(items, "採用").hint).toBe("P");
    expect(find(items, "紫").hint).toBeUndefined();
    expect(find(items, "ラベルなし").disabled).toBeFalsy();
  });

  it("今の値の印は、対象が 1 枚のときだけ付ける", () => {
    const item = { variant_id: 1, rating: 3, flag: 1, color_label: "red", kind: "photo", capture: { utc: null } } as never;
    expect(find(photoMenuItems({ targets: 1, item }), "★★★").checked).toBe(true);
    expect(find(photoMenuItems({ targets: 1, item }), "★★").checked).toBe(false);
    expect(find(photoMenuItems({ targets: 3, item }), "★★★").checked).toBeUndefined();
  });

  it("動画は現像で開けない・現像設定をコピーできない", () => {
    const video = { variant_id: 1, rating: 0, flag: 0, color_label: null, kind: "video", capture: { utc: null } } as never;
    const items = photoMenuItems({ targets: 1, item: video });
    expect(find(items, "現像で開く").disabled).toBe(true);
    expect(find(items, "現像設定をコピー…").disabled).toBe(true);
    expect(find(items, "ルーペで開く").disabled).toBe(false);
  });

  it("ファイルのサブメニューに、ファイル名・パスのコピーを足す", () => {
    const items = photoMenuItems({ targets: 1 });
    expect(find(items, "ファイル名をコピー").disabled).toBe(false);
    expect(find(items, "パスをコピー").disabled).toBe(true);
  });
});

describe("絞り込み・選択のサブメニュー", () => {
  const item = {
    variant_id: 1,
    rating: 4,
    camera: "X-T5",
    lens: null,
    folder_id: 7,
    capture: { utc: "2026-12-10T15:30:00Z", tz_assumed: "+09:00", offset: null },
  } as never;

  it("評価の文言", () => {
    expect(ratingLabel(0)).toBe("評価なし");
    expect(ratingLabel(5)).toBe("★★★★★");
  });

  it("絞り込みは、写真の値を文言に入れ、値のない条件は選べない", () => {
    const sub = filterMenu(item);
    expect(find([sub], "同じカメラ（X-T5）").disabled).toBe(false);
    expect(find([sub], "同じレンズ").disabled).toBe(true);
    expect(find([sub], "同じフォルダ").disabled).toBe(false);
    expect(find([sub], "条件を解除").disabled).toBe(true);
    expect(find([filterMenu(undefined)], "同じ撮影日").disabled).toBe(true);
  });

  it("選択は、写真の評価・撮影日を文言に入れる", () => {
    const sub = selectionMenu(item);
    expect(find([sub], "同じ評価（★★★★）の写真を選ぶ").disabled).toBe(false);
    expect(find([sub], "同じ撮影日（2026-12-11）の写真を選ぶ").disabled).toBe(false);
    expect(find([selectionMenu(undefined)], "同じ撮影日の写真を選ぶ").disabled).toBe(true);
  });
});
