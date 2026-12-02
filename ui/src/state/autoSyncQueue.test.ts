// 自動同期（DEV-39）の送り待ちの扱い: 写真を切り替えてすぐ別の変更を確定しても、前の写真の分を取りこぼさない。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DevelopSettings } from "../api/types";

const h = vi.hoisted(() => ({
  listener: null as null | (() => void),
  catalogChanged: null as null | (() => void),
  develop: { variantId: null as number | null, state: null as unknown, settings: null as unknown },
  paste: vi.fn(async (..._args: unknown[]) => ({ count: 1, needs_upgrade: 0 })),
}));

vi.mock("../api/core", () => ({ pasteSettings: h.paste }));
vi.mock("./develop", () => ({
  developStore: { get: () => h.develop, subscribe: () => () => undefined },
  onSettingsCommitted: (l: () => void) => {
    h.listener = l;
  },
}));
vi.mock("./app", () => ({
  actions: { selectedSummaries: () => [], notify: vi.fn(), reportError: vi.fn() },
  appStore: { get: () => ({ selection: { ids: [1, 2, 9] } }) },
  onCatalogChanged: (l: () => void) => {
    h.catalogChanged = l;
  },
}));
vi.mock("../dialogs/loadedItems", () => ({ loadedSummaries: () => [] }));
vi.mock("../dialogs/pasteLogic", () => ({
  preparePasteTargets: (ids: number[], current: number) => ({ ids: ids.filter((i) => i !== current) }),
}));

import { mockDevelopSettings } from "../api/mock";
import { autoSyncStore, installAutoSync, setAutoSync } from "./autoSync";

function open(variantId: number, settings: DevelopSettings): void {
  h.develop = { variantId, state: {}, settings };
}

function commit(settings: DevelopSettings): void {
  h.develop = { ...h.develop, settings };
  h.listener?.();
}

describe("自動同期: 送り待ち", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.paste.mockClear();
    installAutoSync();
  });
  afterEach(() => {
    setAutoSync(false);
    vi.useRealTimers();
  });

  it("写真を切り替えてすぐ変えても、前の写真の変更を送る", async () => {
    const base = mockDevelopSettings();
    open(1, base);
    setAutoSync(true);
    const a = { ...base, exposure_ev: base.exposure_ev + 1 };
    commit(a);
    // 待ち時間の前に、別の写真に切り替えて変更を確定する。
    open(2, base);
    h.listener?.();
    const b = { ...base, contrast: base.contrast + 10 };
    commit(b);
    expect(h.paste).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(2);
    // 1 回めは写真 1 の設定を、写真 1 以外へ。2 回めは写真 2 の設定を、写真 2 以外へ。
    expect(h.paste.mock.calls[0].slice(0, 2)).toEqual([a, [2, 9]]);
    expect(h.paste.mock.calls[1].slice(0, 2)).toEqual([b, [1, 9]]);
  });

  it("オフにしたら、列で待っている分は、オンに戻しても送らない", async () => {
    const base = mockDevelopSettings();
    open(1, base);
    setAutoSync(true);
    // 1 回めの送信を止めておく。
    let finish: () => void = () => undefined;
    h.paste.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ count: 1, needs_upgrade: 0 }))),
    );
    commit({ ...base, exposure_ev: base.exposure_ev + 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(1);
    // 2 回めは列で待つ。
    commit({ ...base, exposure_ev: base.exposure_ev + 2 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(1);
    setAutoSync(false);
    setAutoSync(true);
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(1);
  });

  it("カタログを切り替えたら、送り待ちも列の分も送らず、オフにする", async () => {
    const base = mockDevelopSettings();
    open(1, base);
    setAutoSync(true);
    let finish: () => void = () => undefined;
    h.paste.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ count: 1, needs_upgrade: 0 }))),
    );
    commit({ ...base, exposure_ev: base.exposure_ev + 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(1);
    // 列で待つ分と、待ち時間の中の分。
    commit({ ...base, exposure_ev: base.exposure_ev + 2 });
    await vi.advanceTimersByTimeAsync(1000);
    commit({ ...base, exposure_ev: base.exposure_ev + 3 });
    h.catalogChanged?.();
    expect(autoSyncStore.get().enabled).toBe(false);
    setAutoSync(true);
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(1);
  });

  it("同じ写真で続けて変えたら、まとめて 1 回送る", async () => {
    const base = mockDevelopSettings();
    open(1, base);
    setAutoSync(true);
    commit({ ...base, exposure_ev: base.exposure_ev + 1 });
    await vi.advanceTimersByTimeAsync(100);
    const last = { ...base, exposure_ev: base.exposure_ev + 2 };
    commit(last);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.paste).toHaveBeenCalledTimes(1);
    expect(h.paste.mock.calls[0][0]).toEqual(last);
  });
});
