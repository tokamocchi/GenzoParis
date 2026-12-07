// スタック（LIB-12）・仮想コピー（LIB-13）の画面の計算（DOM を使わない純粋な計算。docs/04 の 3.10 節）。
//
// - グリッド・フィルムストリップのスタックの印: 折りたたんだスタックは写真の数、展開したスタックは「何枚目 /
//   写真の数」（stackBadgeLabel）。印のクリックと S で折りたたみを切り替える。
// - 選択とスタック（決定事項ログ No.86）: 操作は表示している写真（折りたたんだスタックは代表の 1 枚）だけに
//   付く。削除のダイアログでは、折りたたんだスタックの中に隠れた写真も含めるかを選べる（hiddenStackMembers。
//   既定は含めない）。
// - 写真の右クリックのメニュー（photoMenuEntries）は、項目の種類・文言・使えるかだけを決める（実行は
//   state/stacks.ts）。撮影日時の修正（LIB-16）・処理バージョンの更新（DATA-09）・フォルダへの移動と名前の変更
//   （FILE-02）・見つからない写真の再リンク（FILE-04）のダイアログも、このメニューから開ける。

import type {
  AutoStackReport,
  DeleteKind,
  FileStatus,
  StackBadge,
  StackInfo,
  VariantBrief,
  VariantId,
  VariantSummary,
} from "../api/types";
import { parseRangeInput } from "./filterLogic";

/** 仮想コピーの名前の文字数の上限（genzo-catalog の MAX_VARIANT_NAME_CHARS と同じ）。 */
export const MAX_COPY_NAME_CHARS = 200;

/** 自動スタックの間隔の上限（秒。genzo-api の MAX_AUTO_STACK_GAP_SECONDS と同じ）。 */
export const MAX_AUTO_STACK_GAP_SECONDS = 3600;

/** 自動スタックの間隔の既定値（秒。**仮置き**: 連写の 1 回分がまとまる程度）。 */
export const DEFAULT_AUTO_STACK_GAP_SECONDS = 2;

/** スタックの印の文字（折りたたみ: 写真の数、展開: 何枚目 / 写真の数）。`wide` なら言葉を足す。 */
export function stackBadgeLabel(b: StackBadge, wide: boolean): string {
  if (b.collapsed) return wide ? `スタック ${b.count}` : String(b.count);
  return `${b.position}/${b.count}`;
}

/** スタックの印の説明（ツールチップ）。 */
export function stackBadgeTitle(b: StackBadge): string {
  if (b.collapsed) return `スタック（${b.count} 枚を折りたたみ中）。クリックか S で展開`;
  const top = b.position === 1 ? "。一番上の写真" : "";
  return `スタックの ${b.position} 枚目（${b.count} 枚）${top}。クリックか S で折りたたむ`;
}

/** 仮想コピーの名前を確かめる（問題がなければ null）。コアと同じ規則（空でない・200 文字まで・制御文字なし）。 */
export function validateCopyName(name: string): string | null {
  const t = name.trim();
  if (t === "") return "名前を入れてください";
  if ([...t].length > MAX_COPY_NAME_CHARS) return `名前は ${MAX_COPY_NAME_CHARS} 文字までにしてください`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(t)) return "改行・タブなどの制御文字は使えません";
  return null;
}

/** 自動スタックの間隔の入力（秒。小数・全角の数字も読む）を読む。読めない・範囲の外なら null。 */
export function parseGapSeconds(text: string): number | null {
  const r = parseRangeInput(text, false, MAX_AUTO_STACK_GAP_SECONDS);
  return r.ok && r.value !== null ? r.value : null;
}

/** 自動スタックの結果（見込み・実行）の文。 */
export function describeAutoStack(r: AutoStackReport): string[] {
  const n = (v: number) => v.toLocaleString("ja-JP");
  const lines: string[] = [];
  if (r.stacks === 0) {
    lines.push(`この間隔でまとめられる写真はありません（対象 ${n(r.considered)} 枚）。`);
  } else if (r.dry_run) {
    lines.push(`${n(r.stacks)} 個のスタックを作ります（${n(r.photos)} 枚。対象 ${n(r.considered)} 枚）。`);
  } else {
    lines.push(`${n(r.stacks)} 個のスタックを作りました（${n(r.photos)} 枚）。`);
  }
  if (r.skipped_in_stacks > 0) lines.push(`すでにスタックに入っている ${n(r.skipped_in_stacks)} 枚は対象にしません。`);
  if (r.skipped_without_time > 0) lines.push(`撮影日時の分からない ${n(r.skipped_without_time)} 枚は対象にしません。`);
  return lines;
}

/**
 * 選んだ写真のうち、折りたたんだスタックの代表のものについて、そのスタックの中に隠れている写真（選んでいない
 * もの）。展開したスタックの写真は表示されているので含めない。重なりは除き、スタックの順に並べる。
 */
export function hiddenStackMembers(selected: readonly VariantId[], stacks: readonly StackInfo[]): VariantId[] {
  const chosen = new Set(selected);
  const out: VariantId[] = [];
  const seen = new Set<VariantId>();
  for (const s of stacks) {
    if (!s.collapsed || !s.members.some((m) => chosen.has(m))) continue;
    for (const m of s.members) {
      if (!chosen.has(m) && !seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
  }
  return out;
}

/**
 * Delete・Backspace で開く削除のダイアログの既定の種類: 対象がすべて仮想コピーと分かっていれば「仮想コピーだけを
 * 削除」（カタログからの除去を既定にすると、マスターと元の写真ごと除いてしまうため。Lightroom と同じ）。分から
 * ないもの・マスターが含まれていれば「カタログから除去」。
 */
export function defaultDeleteKind(
  targets: readonly VariantId[],
  lookup: (id: VariantId) => Pick<VariantSummary, "is_master"> | undefined,
): DeleteKind {
  if (targets.length === 0) return "remove_from_catalog";
  return targets.every((id) => lookup(id)?.is_master === false) ? "virtual_copies" : "remove_from_catalog";
}

/** 同じ写真のマスター・仮想コピーの一覧の 1 行の名前。 */
export function variantBriefLabel(v: VariantBrief): string {
  return v.is_master ? "マスター（元の写真）" : `仮想コピー: ${v.name ?? "（名前なし）"}`;
}

/** 写真の右クリックのメニューの項目の種類（実行は state/stacks.ts の runPhotoMenu）。 */
export type PhotoMenuAction =
  | "create_copy"
  | "rename_copy"
  | "make_master"
  | "group"
  | "add_to_stack"
  | "toggle_stack"
  | "set_top"
  | "remove_from_stack"
  | "unstack"
  | "expand_all"
  | "collapse_all"
  | "auto_stack"
  | "culling_assist"
  | "collection_first"
  | "collection_up"
  | "collection_down"
  | "collection_last"
  | "edit_capture_time"
  | "edit_location"
  | "gpx_location"
  | "upgrade_process"
  | "apply_preset"
  | "auto_tone"
  | "reset_develop"
  | "move_to_folder"
  | "rename_files"
  | "relink"
  | "edit_external"
  | "build_smart_preview"
  | "discard_smart_preview"
  | "write_xmp"
  | "read_xmp"
  | "reveal"
  | "composite_lighten"
  | "composite_darken"
  | "composite_average"
  | "export"
  | "export_previous"
  | "delete";

export interface PhotoMenuEntry {
  action: PhotoMenuAction;
  label: string;
  /** ショートカット（keyboard.ts の書き方）。 */
  keys?: string;
  enabled: boolean;
  /** 危険な操作（削除）。 */
  danger?: boolean;
}

/** 区切り線。 */
export const PHOTO_MENU_SEPARATOR = "separator" as const;

/** 写真の右クリックのメニューの、項目をまとめたサブメニュー（[`photoMenuTree`]）。 */
export interface PhotoMenuGroup {
  group: string;
  entries: (PhotoMenuEntry | typeof PHOTO_MENU_SEPARATOR)[];
  /** 中の項目のどれかが使えるか（どれも使えなければ、サブメニューを開けない）。 */
  enabled: boolean;
}

export type PhotoMenuNode = PhotoMenuEntry | PhotoMenuGroup | typeof PHOTO_MENU_SEPARATOR;

/** サブメニューにまとめる項目（上から順。`null` は区切り線）。ここにない項目は、メニューの一番上の段に出す。 */
const PHOTO_MENU_GROUPS: { group: string; actions: (PhotoMenuAction | null)[] }[] = [
  { group: "仮想コピー", actions: ["create_copy", "rename_copy", "make_master"] },
  {
    group: "スタック",
    actions: [
      "group",
      "add_to_stack",
      "toggle_stack",
      "set_top",
      "remove_from_stack",
      "unstack",
      null,
      "expand_all",
      "collapse_all",
      "auto_stack",
    ],
  },
  {
    group: "コレクションの中の並べ替え",
    actions: ["collection_first", "collection_up", "collection_down", "collection_last"],
  },
  { group: "撮影情報", actions: ["edit_capture_time", "edit_location", "gpx_location"] },
  { group: "現像", actions: ["apply_preset", "auto_tone", "upgrade_process", null, "reset_develop"] },
  { group: "合成", actions: ["composite_lighten", "composite_darken", "composite_average"] },
  { group: "ファイル", actions: ["move_to_folder", "rename_files", "relink", null, "edit_external", "write_xmp", "read_xmp", null, "build_smart_preview", "discard_smart_preview"] },
];

/** メニューの一番上の段の並び（サブメニューは名前、項目は種類、`null` は区切り線）。 */
const PHOTO_MENU_TOP: ({ group: string } | PhotoMenuAction | null)[] = [
  { group: "仮想コピー" },
  { group: "スタック" },
  { group: "コレクションの中の並べ替え" },
  null,
  { group: "撮影情報" },
  { group: "現像" },
  { group: "合成" },
  "culling_assist",
  null,
  "reveal",
  { group: "ファイル" },
  null,
  "export",
  "export_previous",
  null,
  "delete",
];

/**
 * 写真の右クリックのメニュー（[`photoMenuEntries`] の項目を、種類ごとのサブメニューにまとめたもの。項目が多いので、
 * 一番上の段には、サブメニューと、よく使う項目（選別支援・ファイル管理で表示・書き出し・削除）だけを出す）。
 * 出さない項目（コレクションの順でないときの並べ替え）だけのサブメニューは出さない。
 */
export function photoMenuTree(...args: Parameters<typeof photoMenuEntries>): PhotoMenuNode[] {
  const byAction = new Map<PhotoMenuAction, PhotoMenuEntry>();
  for (const e of photoMenuEntries(...args)) {
    if (e !== PHOTO_MENU_SEPARATOR) byAction.set(e.action, e);
  }
  const groups = new Map<string, PhotoMenuGroup>();
  for (const g of PHOTO_MENU_GROUPS) {
    const entries: PhotoMenuGroup["entries"] = [];
    for (const a of g.actions) {
      if (a === null) entries.push(PHOTO_MENU_SEPARATOR);
      else {
        const e = byAction.get(a);
        if (e) entries.push(e);
      }
    }
    const items = entries.filter((e): e is PhotoMenuEntry => e !== PHOTO_MENU_SEPARATOR);
    if (items.length > 0) groups.set(g.group, { group: g.group, entries, enabled: items.some((e) => e.enabled) });
  }
  const out: PhotoMenuNode[] = [];
  for (const t of PHOTO_MENU_TOP) {
    if (t === null) {
      // 区切り線は、続けて出さない・先頭に出さない。
      if (out.length > 0 && out[out.length - 1] !== PHOTO_MENU_SEPARATOR) out.push(PHOTO_MENU_SEPARATOR);
    } else if (typeof t === "string") {
      const e = byAction.get(t);
      if (e) out.push(e);
    } else {
      const g = groups.get(t.group);
      if (g) out.push(g);
    }
  }
  while (out[out.length - 1] === PHOTO_MENU_SEPARATOR) out.pop();
  return out;
}

/**
 * 元ファイルを OS のファイル管理で表示する項目の文言（Windows はエクスプローラー、macOS は Finder。ほかは
 * ファイルマネージャー）。`platform` は navigator.platform か userAgent（テスト用に渡せる）。
 */
export function revealLabel(
  platform: string = typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent,
): string {
  if (/Mac|iPhone|iPad/i.test(platform)) return "Finder で表示";
  if (/Win/i.test(platform)) return "エクスプローラーで表示";
  return "ファイルマネージャーで表示";
}

/**
 * 写真の右クリックのメニューの項目。`targets` は操作の対象の数、`current` は右クリックした（表示中の）写真の
 * 項目（読み込んでいなければ undefined）。
 */
export function photoMenuEntries(
  targets: number,
  current: (Pick<VariantSummary, "is_master" | "stack" | "kind"> & { file_status?: FileStatus }) | undefined,
  /** コレクションを「コレクションの順」で表示しているか（そのときだけ、コレクションの中の並べ替えを出す）。 */
  collectionOrder = false,
): (PhotoMenuEntry | typeof PHOTO_MENU_SEPARATOR)[] {
  const stack = current?.stack ?? null;
  const any = targets >= 1 || current !== undefined;
  const isCopy = current?.is_master === false;
  const isVideo = current?.kind === "video";
  return [
    { action: "create_copy", label: "仮想コピーを作る", keys: "mod+'", enabled: current !== undefined && !isVideo },
    { action: "rename_copy", label: "仮想コピーの名前を変える…", enabled: isCopy },
    { action: "make_master", label: "元の写真（マスター）にする", enabled: isCopy },
    PHOTO_MENU_SEPARATOR,
    { action: "group", label: "スタックにまとめる", keys: "mod+g", enabled: targets >= 2 },
    { action: "add_to_stack", label: "選んだ写真をスタックに足す", enabled: targets >= 2 },
    {
      action: "toggle_stack",
      label: stack?.collapsed === false ? "スタックを折りたたむ" : "スタックを展開",
      keys: "s",
      enabled: stack !== null,
    },
    { action: "set_top", label: "スタックの一番上にする", keys: "shift+s", enabled: stack !== null && stack.position > 1 },
    { action: "remove_from_stack", label: "スタックから外す", enabled: stack !== null },
    { action: "unstack", label: "スタックを解除", keys: "mod+shift+g", enabled: stack !== null },
    PHOTO_MENU_SEPARATOR,
    { action: "expand_all", label: "すべてのスタックを展開", enabled: true },
    { action: "collapse_all", label: "すべてのスタックを折りたたむ", enabled: true },
    { action: "auto_stack", label: "撮影時刻でスタック…", enabled: true },
    // 選別支援（ORG-06）: 選んだ写真から、似た写真のグループと、ピントの甘い見込みの写真を探す（何も変えない）。
    { action: "culling_assist", label: "選別支援（似た写真・ピントの甘い写真を探す）…", enabled: targets >= 2 },
    PHOTO_MENU_SEPARATOR,
    // 手動のコレクションの中の並べ替え（LIB-10）。並べ替えを「コレクションの順」にしているときだけ出す
    // （手動のコレクションでなければ、実行するときに知らせる）。
    ...(collectionOrder
      ? [
          { action: "collection_first", label: "コレクションの先頭へ移す", enabled: any } as PhotoMenuEntry,
          { action: "collection_up", label: "コレクションの中で 1 つ前へ", enabled: any } as PhotoMenuEntry,
          { action: "collection_down", label: "コレクションの中で 1 つ後ろへ", enabled: any } as PhotoMenuEntry,
          { action: "collection_last", label: "コレクションの最後へ移す", enabled: any } as PhotoMenuEntry,
          PHOTO_MENU_SEPARATOR,
        ]
      : []),
    { action: "edit_capture_time", label: "撮影日時を修正…", enabled: any },
    // 位置情報の後付け（LIB-21）。動画には付けない（まとめて選んだ中の動画はコアが除く）。
    { action: "edit_location", label: "位置を付ける…", enabled: any && !(targets <= 1 && isVideo) },
    // GPX のログからの位置付け（LIB-21）: ログと撮影日時を照らし合わせて、写真ごとに位置を付ける。
    { action: "gpx_location", label: "GPX のログから位置を付ける…", enabled: any && !(targets <= 1 && isVideo) },
    { action: "apply_preset", label: "現像プリセットを適用…", enabled: any && !(targets <= 1 && isVideo) },
    // 一括の自動補正（DEV-32）: 選んだ写真のそれぞれに、現像の「自動」と同じ値を入れる（動画はコアが飛ばす）。
    { action: "auto_tone", label: "自動補正を当てる…", enabled: any && !(targets <= 1 && isVideo) },
    { action: "upgrade_process", label: "処理バージョンを最新に更新…", enabled: any && !(targets <= 1 && isVideo) },
    // 現像設定をまとめて初期化する（現像の画面の「すべてリセット」と同じ。確かめるダイアログを出す）。
    { action: "reset_develop", label: "現像設定をすべてリセット…", enabled: any && !(targets <= 1 && isVideo) },
    PHOTO_MENU_SEPARATOR,
    { action: "move_to_folder", label: "フォルダへ移動…", enabled: any },
    { action: "rename_files", label: "ファイルの名前を変える…", keys: "F2", enabled: any },
    { action: "relink", label: "見つからない写真を探す…", enabled: current?.file_status === "missing" },
    // 外部エディタで編集（FILE-05）: 右クリックした写真の 16bit TIFF を作って取り込み、OS の既定のアプリで開く。
    {
      action: "edit_external",
      label: "外部エディタで編集…",
      enabled: current !== undefined && !isVideo && current.file_status !== "missing",
    },
    // XMP サイドカー（FILE-06）: 元のファイルの隣の .xmp に、評価・キーワードなどを書き出す・読み込む。
    { action: "write_xmp", label: "XMP サイドカーを書き出す…", enabled: any },
    { action: "read_xmp", label: "XMP サイドカーを読み込む…", enabled: any },
    // スマートプレビュー（PRV-05）: 元のファイルがつながっていなくても現像できる、縮小した中間の画像を作る・消す。
    { action: "build_smart_preview", label: "スマートプレビューを作る…", enabled: any && !(targets <= 1 && isVideo) },
    { action: "discard_smart_preview", label: "スマートプレビューを消す…", enabled: any && !(targets <= 1 && isVideo) },
    // 右クリックした写真の元ファイルを、OS のファイル管理（エクスプローラー・Finder）で、保存先のフォルダを開いて
    // 選んだ状態で表示する（何も変えない。見つからないファイルは表示できない）。
    {
      action: "reveal",
      label: revealLabel(),
      enabled: current !== undefined && current.file_status !== "missing",
    },
    PHOTO_MENU_SEPARATOR,
    // 比較明・比較暗合成（DEV-34）: 2 枚以上を選んでいるとき（動画はコアが除く）。
    { action: "composite_lighten", label: "比較明合成…", enabled: targets >= 2 },
    { action: "composite_darken", label: "比較暗合成…", enabled: targets >= 2 },
    { action: "composite_average", label: "平均合成…", enabled: targets >= 2 },
    PHOTO_MENU_SEPARATOR,
    // 書き出し（EXP-01）と、前回と同じ設定・同じ書き出し先での書き出し（EXP-10。ダイアログを開かない）。
    { action: "export", label: "書き出し…", keys: "mod+shift+e", enabled: any },
    { action: "export_previous", label: "前回と同じ設定で書き出す", keys: "mod+alt+shift+e", enabled: any },
    PHOTO_MENU_SEPARATOR,
    // 削除のダイアログ（FILE-01）。手動のコレクションを表示していても、コレクションから外すのではなく削除の
    // ダイアログを開く（Delete キーとは違うので、キーは添えない。state/organize.ts の openDeleteDialog）。
    { action: "delete", label: "削除…", enabled: any, danger: true },
  ];
}
