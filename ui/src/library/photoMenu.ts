// 写真の右クリックのメニューの項目（グリッドとフィルムストリップで共通）。stackLogic.ts の photoMenuTree の項目を、
// 種類ごとのサブメニューにまとめた MenuEntry にし、選ぶと state/stacks.ts の runPhotoMenu で実行する。

import type { VariantSummary } from "../api/types";
import { MENU_SEPARATOR, type MenuEntry, type MenuItem } from "../components/Menu";
import { comboLabel } from "../keyboard";
import { actions, appStore } from "../state/app";
import { searchCache } from "../state/search";
import { runPhotoMenu } from "../state/stacks";
import { PHOTO_MENU_SEPARATOR, type PhotoMenuAction, type PhotoMenuEntry, photoMenuTree } from "./stackLogic";

export interface PhotoMenuOptions {
  /** 操作の対象の数（既定: 今の操作の対象 actions.targets() の数）。 */
  targets?: number;
  /** 右クリックした写真の項目（既定: 表示中の写真）。 */
  item?: VariantSummary;
  /**
   * 項目を選んだとき、実行の前に呼ぶ（右クリックした写真を選ぶなど）。false を返せば実行しない。
   */
  before?: () => Promise<boolean>;
}

/** 写真の右クリックのメニューの項目（種類ごとのサブメニューにまとめたもの）。 */
export function photoMenuItems(opts: PhotoMenuOptions = {}): MenuEntry[] {
  const { filter, sort, selection } = appStore.get();
  const cur = selection.current;
  const item = "item" in opts ? opts.item : cur === null ? undefined : searchCache.getLoadedById(cur);
  const targets = opts.targets ?? actions.targets().length;
  const collectionOrder = (filter.collection_id ?? null) !== null && sort.key === "collection_order";
  const run = async (action: PhotoMenuAction) => {
    if (opts.before && !(await opts.before())) return;
    await runPhotoMenu(action);
  };
  const toItem = (m: PhotoMenuEntry | typeof PHOTO_MENU_SEPARATOR): MenuItem | typeof MENU_SEPARATOR =>
    m === PHOTO_MENU_SEPARATOR
      ? MENU_SEPARATOR
      : {
          label: m.label,
          hint: m.keys ? comboLabel(m.keys) : undefined,
          disabled: !m.enabled,
          danger: m.danger,
          onSelect: () => void run(m.action),
        };
  // 項目が多いので、種類ごとのサブメニューにまとめて出す（stackLogic の photoMenuTree）。
  return photoMenuTree(targets, item, collectionOrder).map((m) =>
    m !== PHOTO_MENU_SEPARATOR && "group" in m
      ? { label: m.group, items: m.entries.map(toItem), disabled: !m.enabled }
      : toItem(m),
  );
}
