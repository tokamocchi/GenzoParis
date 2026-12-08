import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MenuEntry, MenuItem } from "../components/Menu";

const runPhotoMenu = vi.fn(async () => {});
vi.mock("../state/stacks", () => ({ runPhotoMenu: (...a: unknown[]) => runPhotoMenu(...(a as [])) }));

const { photoMenuItems } = await import("./photoMenu");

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
});
