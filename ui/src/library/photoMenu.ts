// 写真の右クリックのメニューの項目（グリッド・フィルムストリップ・ルーペなどの画像で共通）。
//
// - 上の段: よく使う操作（ルーペ・現像で開く、評価・フラグ・カラーラベル、ターゲットコレクション、現像設定の
//   コピー・貼り付け、選択、絞り込み）。
// - 続けて、stackLogic.ts の photoMenuTree の項目を、種類ごとのサブメニューにまとめた MenuEntry にし、選ぶと
//   state/stacks.ts の runPhotoMenu で実行する。

import * as core from "../api/core";
import type { ColorLabel, Flag, Rating, VariantId, VariantSummary } from "../api/types";
import { MENU_SEPARATOR, type MenuEntry, type MenuItem, type MenuSub } from "../components/Menu";
import { pasteFromClipboard } from "../dialogs/CopySettingsDialog";
import { COLOR_LABEL_NAMES } from "../format";
import { comboLabel } from "../keyboard";
import { actions, appStore, selectsMany } from "../state/app";
import { toggleTargetCollection } from "../state/organize";
import { searchCache } from "../state/search";
import { captureDay } from "../state/selectLogic";
import { runPhotoMenu } from "../state/stacks";
import { copyText } from "./clipboard";
import { activeConditionCount, clearConditions, localDateToUtc, utcToLocalDate } from "./filterLogic";
import { primaryFile } from "./metadataLogic";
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
  /** 現像設定の貼り付けの対象（既定: actions.pasteTargets()）。 */
  pasteTargets?: VariantId[];
}

const RATINGS: Rating[] = [5, 4, 3, 2, 1, 0];
const FLAGS: { flag: Flag; label: string; key: string }[] = [
  { flag: 1, label: "採用", key: "p" },
  { flag: 0, label: "フラグなし", key: "u" },
  { flag: -1, label: "不採用", key: "x" },
];
const LABELS: { label: ColorLabel | null; key: string | null }[] = [
  { label: "red", key: "6" },
  { label: "yellow", key: "7" },
  { label: "green", key: "8" },
  { label: "blue", key: "9" },
  { label: "purple", key: null },
  { label: null, key: null },
];

/** 評価の項目の文言（★★★・評価なし）。 */
export function ratingLabel(r: Rating): string {
  return r === 0 ? "評価なし" : "★".repeat(r);
}

/** 写真と同じ条件で絞り込む項目（撮影日・カメラ・レンズ・フォルダ）と、条件の解除。 */
export function filterMenu(item: VariantSummary | undefined): MenuSub {
  const { filter, catalog } = appStore.get();
  const offset = catalog?.core_settings.default_utc_offset_minutes ?? 0;
  // 絞り込みの帯の撮影日と同じく、カタログの既定のタイムゾーンの日付で絞り込む。
  const day = item?.capture.utc ? utcToLocalDate(item.capture.utc, offset, false) : "";
  const from = day ? localDateToUtc(day, offset, false) : null;
  const until = day ? localDateToUtc(day, offset, true) : null;
  const active = activeConditionCount(filter);
  return {
    label: "絞り込み",
    items: [
      {
        label: day ? `同じ撮影日（${day}）` : "同じ撮影日",
        disabled: from === null || until === null,
        onSelect: () => actions.setFilter({ captured_from: from, captured_until: until }),
      },
      {
        label: item?.camera ? `同じカメラ（${item.camera}）` : "同じカメラ",
        disabled: !item?.camera,
        onSelect: () => item?.camera && actions.setFilter({ cameras: [item.camera] }),
      },
      {
        label: item?.lens ? `同じレンズ（${item.lens}）` : "同じレンズ",
        disabled: !item?.lens,
        onSelect: () => item?.lens && actions.setFilter({ lenses: [item.lens] }),
      },
      {
        label: "同じフォルダ",
        disabled: !item,
        onSelect: () => item && actions.showFolder(item.folder_id, false),
      },
      MENU_SEPARATOR,
      {
        label: active > 0 ? `条件を解除（${active} 個）` : "条件を解除",
        disabled: active === 0,
        onSelect: () => actions.replaceFilter(clearConditions(appStore.get().filter)),
      },
    ],
  };
}

/** 選択の操作（グリッド・地図）。`item` は右クリックした写真（同じ評価・同じ撮影日の基準）。 */
export function selectionMenu(item: VariantSummary | undefined): MenuSub {
  const day = captureDay(item?.capture);
  return {
    label: "選択",
    items: [
      { label: "すべて選ぶ", hint: comboLabel("mod+a"), onSelect: () => void actions.selectAll() },
      { label: "選択を解除", hint: comboLabel("mod+d"), onSelect: () => actions.selectNone() },
      { label: "選択を反転", hint: comboLabel("mod+i"), onSelect: () => void actions.selectBy({ kind: "invert" }) },
      MENU_SEPARATOR,
      {
        label: item ? `同じ評価（${ratingLabel(item.rating)}）の写真を選ぶ` : "同じ評価の写真を選ぶ",
        disabled: !item,
        onSelect: () => item && void actions.selectBy({ kind: "rating", rating: item.rating }),
      },
      {
        label: day ? `同じ撮影日（${day}）の写真を選ぶ` : "同じ撮影日の写真を選ぶ",
        disabled: day === null,
        onSelect: () => day !== null && void actions.selectBy({ kind: "day", day }),
      },
    ],
  };
}

/** 操作の対象の写真のファイル名（選んだ順。1 行に 1 つ）をコピーする。 */
async function copyFileNames(item: VariantSummary | undefined): Promise<void> {
  const ids = new Set(actions.targets());
  const names: string[] = [];
  for (const s of actions.selectedSummaries()) if (ids.has(s.variant_id)) names.push(s.file_name);
  if (names.length === 0 && item) names.push(item.file_name);
  if (names.length === 0) return;
  await copyText(names.join("\n"), names.length > 1 ? `${names.length.toLocaleString("ja-JP")} 枚のファイル名` : "ファイル名");
}

/** 表示中の写真の元ファイルのパスをコピーする。 */
async function copyFilePath(): Promise<void> {
  const id = appStore.get().selection.current;
  if (id === null) return;
  try {
    const path = primaryFile((await core.variantDetails(id)).files)?.path ?? null;
    if (path === null) {
      actions.notify("warning", "元ファイルの場所が分かりません（ドライブが接続されていない可能性があります）");
      return;
    }
    await copyText(path, "パス");
  } catch (e) {
    actions.reportError(e, "パスをコピーできません");
  }
}

/** 写真の右クリックのメニューの項目（よく使う操作と、種類ごとのサブメニュー）。 */
export function photoMenuItems(opts: PhotoMenuOptions = {}): MenuEntry[] {
  const { filter, sort, selection, mode, clipboard } = appStore.get();
  const cur = selection.current;
  const item = "item" in opts ? opts.item : cur === null ? undefined : searchCache.getLoadedById(cur);
  const targets = opts.targets ?? actions.targets().length;
  const collectionOrder = (filter.collection_id ?? null) !== null && sort.key === "collection_order";
  /** 右クリックした写真を選ぶなどの準備（before）をしてから実行する。 */
  const guard = (fn: () => unknown) => () =>
    void (async () => {
      if (opts.before && !(await opts.before())) return;
      await fn();
    })();
  const run = (action: PhotoMenuAction) => guard(() => runPhotoMenu(action));
  const toItem = (m: PhotoMenuEntry | typeof PHOTO_MENU_SEPARATOR): MenuItem | typeof MENU_SEPARATOR =>
    m === PHOTO_MENU_SEPARATOR
      ? MENU_SEPARATOR
      : {
          label: m.label,
          hint: m.keys ? comboLabel(m.keys) : undefined,
          disabled: !m.enabled,
          danger: m.danger,
          onSelect: run(m.action),
        };
  // 項目が多いので、種類ごとのサブメニューにまとめて出す（stackLogic の photoMenuTree）。
  const tree = photoMenuTree(targets, item, collectionOrder).map((m): MenuEntry =>
    m !== PHOTO_MENU_SEPARATOR && "group" in m
      ? { label: m.group, items: m.entries.map(toItem), disabled: !m.enabled }
      : toItem(m),
  );
  // 「ファイル」のサブメニューの先頭に、ファイル名・パスのコピーを足す。
  for (const e of tree) {
    if (e !== MENU_SEPARATOR && "items" in e && e.label === "ファイル") {
      e.items.unshift(
        { label: "ファイル名をコピー", disabled: !item && targets === 0, onSelect: guard(() => copyFileNames(item)) },
        { label: "パスをコピー", disabled: !item, onSelect: guard(copyFilePath) },
        MENU_SEPARATOR,
      );
      e.disabled = false;
    }
  }

  const any = targets >= 1 || item !== undefined;
  const isVideo = item?.kind === "video";
  // 印（今の値）は、対象が 1 枚のときだけ付ける。
  const one = targets <= 1 ? item : undefined;
  const pasteTo = opts.pasteTargets ?? actions.pasteTargets();
  const pasteN = pasteTo.length > 1 ? `（${pasteTo.length.toLocaleString("ja-JP")} 枚）` : "";
  const quick: MenuEntry[] = [
    { label: "ルーペで開く", hint: comboLabel("e"), disabled: !any || mode === "loupe", onSelect: guard(() => actions.setMode("loupe")) },
    {
      label: "現像で開く",
      hint: comboLabel("d"),
      disabled: !any || isVideo || mode === "develop",
      onSelect: guard(() => actions.setMode("develop")),
    },
    MENU_SEPARATOR,
    {
      label: "評価",
      disabled: !any,
      items: RATINGS.map((r) => ({
        label: ratingLabel(r),
        hint: String(r),
        checked: one ? one.rating === r : undefined,
        onSelect: guard(() => actions.setRating(r)),
      })),
    },
    {
      label: "フラグ",
      disabled: !any,
      items: FLAGS.map((f) => ({
        label: f.label,
        hint: comboLabel(f.key),
        checked: one ? one.flag === f.flag : undefined,
        onSelect: guard(() => actions.setFlag(f.flag)),
      })),
    },
    {
      label: "カラーラベル",
      disabled: !any,
      items: LABELS.map((l) => ({
        label: l.label ? COLOR_LABEL_NAMES[l.label] : "ラベルなし",
        hint: l.key ?? undefined,
        checked: one ? one.color_label === l.label : undefined,
        onSelect: guard(() => actions.setColorLabel(l.label)),
      })),
    },
    {
      label: "ターゲットコレクションに入れる・外す",
      hint: comboLabel("b"),
      disabled: !any,
      onSelect: guard(toggleTargetCollection),
    },
    MENU_SEPARATOR,
    {
      label: "現像設定をコピー…",
      hint: comboLabel("mod+shift+c"),
      disabled: !item || isVideo,
      onSelect: () => item && actions.openDialog({ kind: "copy_settings", variantId: item.variant_id }),
    },
    {
      // 項目を選んでコピーしていればそのまま写す。なければ貼り付けのダイアログで選ぶ（「…」を付ける）。
      label: `現像設定を貼り付け${clipboard && !clipboard.groups ? "…" : ""}${pasteN}`,
      hint: comboLabel("mod+shift+v"),
      disabled: !clipboard || pasteTo.length === 0,
      onSelect: () => void pasteFromClipboard(pasteTo),
    },
    MENU_SEPARATOR,
    ...(selectsMany(mode) ? [selectionMenu(item)] : []),
    filterMenu(item),
    MENU_SEPARATOR,
  ];
  return [...quick, ...tree];
}
