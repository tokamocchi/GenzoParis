// 項目を選んでコピーした現像設定の貼り付け（フィルムストリップの右クリック・Ctrl / ⌘ + Shift + V。
// dialogs/CopySettingsDialog.tsx の pasteFromClipboard）のテスト。

import { beforeEach, describe, expect, it } from "vitest";

import { installBridge } from "../api/bridge";
import { MockBridge, mockDevelopSettings, mockPasteCommands } from "../api/mock";
import type { DevelopState, VariantId } from "../api/types";
import { actions, appStore } from "../state/app";
import { applySettings, developStore } from "../state/develop";
import { pasteFromClipboard } from "./CopySettingsDialog";
import { selectAllGroups, toSettingGroups } from "./pasteLogic";

const id = (n: number) => n as VariantId;

describe("コピーした現像設定の貼り付け", () => {
  let mock: MockBridge;
  beforeEach(() => {
    mock = new MockBridge();
    installBridge(mock);
    actions.closeDialog();
    actions.setClipboard(null);
  });

  it("コピーのときに選んだ項目を、ダイアログを出さずに写す（コピー元は除く）", async () => {
    const { sent } = mockPasteCommands(mock);
    const groups = toSettingGroups({ ...selectAllGroups(false), basic_tone: true });
    actions.setClipboard({ settings: mockDevelopSettings(), from: id(1), groups });
    await pasteFromClipboard([id(1), id(2), id(3)]);
    expect(appStore.get().dialog).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "paste_settings", targets: [2, 3], groups, process_version: "keep" });
  });

  it("項目を選ばずにコピーしていれば（ショートカットなど）、貼り付けのダイアログで選ぶ", async () => {
    const { sent } = mockPasteCommands(mock);
    actions.setClipboard({ settings: mockDevelopSettings(), from: id(1) });
    await pasteFromClipboard([id(2)]);
    expect(sent).toHaveLength(0);
    expect(appStore.get().dialog).toEqual({ kind: "paste_settings", targets: [2] });
  });

  it("現像中の写真へ貼り付けている間の編集は受け付けない（貼り付けた値を古い値で上書きしない）", async () => {
    mockPasteCommands(mock);
    const before = mockDevelopSettings();
    developStore.set({ variantId: id(2), state: { settings: before } as unknown as DevelopState, settings: before });
    const groups = toSettingGroups(selectAllGroups(true));
    actions.setClipboard({ settings: mockDevelopSettings(), from: id(1), groups });
    const pasting = pasteFromClipboard([id(2)]);
    expect(developStore.get().pasting).toBe(true);
    const edited = { ...before, exposure_ev: 1.5 };
    expect(applySettings(edited, false)).toBeNull();
    expect(developStore.get().settings).toBe(before);
    await pasting;
    expect(developStore.get().pasting).toBe(false);
    developStore.set({ variantId: null, state: null, settings: null });
  });

  it("続けて貼り付けたら、すべての貼り付けが終わるまで編集を止めたままにする", async () => {
    mockPasteCommands(mock);
    const before = mockDevelopSettings();
    developStore.set({ variantId: id(2), state: { settings: before } as unknown as DevelopState, settings: before });
    actions.setClipboard({ settings: mockDevelopSettings(), from: id(1), groups: toSettingGroups(selectAllGroups(true)) });
    let secondDone = false;
    const first = pasteFromClipboard([id(2)]);
    const second = pasteFromClipboard([id(2)]).then(() => {
      secondDone = true;
    });
    await first;
    if (!secondDone) expect(developStore.get().pasting).toBe(true);
    await second;
    expect(developStore.get().pasting).toBe(false);
    developStore.set({ variantId: null, state: null, settings: null });
  });

  it("貼り付け先がコピー元だけなら何も送らない", async () => {
    const { sent } = mockPasteCommands(mock);
    actions.setClipboard({ settings: mockDevelopSettings(), from: id(1), groups: toSettingGroups(selectAllGroups(true)) });
    await pasteFromClipboard([id(1)]);
    expect(sent).toHaveLength(0);
  });
});
