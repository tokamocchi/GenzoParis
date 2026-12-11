// アプリ全体の状態（表示モード・検索の条件・選択・ダイアログ・通知・ジョブ）と操作。
//
// 画面の各部（library・viewer・develop・dialogs）は、ここの `appStore` を購読し、`actions` で変える。

import * as app from "../api/app";
import * as core from "../api/core";
import { describeError, isStale, toApiError } from "../api/errors";
import { onCoreEvent } from "../api/events";
import type {
  AppStatus,
  AssetKind,
  CatalogStatus,
  CloseFailure,
  CollectionId,
  CollectionKind,
  ColorLabel,
  CompositeMode,
  CoreEvent,
  CoreSettings,
  CrashReportSummary,
  DeleteKind,
  DevelopSettings,
  SettingGroups,
  ErrorInfo,
  Flag,
  FolderId,
  HistoryEntryId,
  ImportOptions,
  JobInfo,
  JobKind,
  JobStage,
  JobState,
  KeywordId,
  PresetKind,
  Rating,
  SearchFilter,
  SearchSort,
  SnapshotId,
  VariantId,
  VariantMarks,
  VariantSummary,
} from "../api/types";
import { describeImportReport } from "../dialogs/importLogic";
import { notifyResult } from "../dialogs/resultLog";
import { describeCheckJob } from "../library/fileOpsLogic";
import {
  MARK_LABEL,
  type MarkEdit,
  MarkHistory,
  type MarkKind,
  type MarkValue,
  editOf,
  groupByValue,
  partOf,
  steppedRating,
} from "./markLogic";
import { type CatalogChangeSet, searchCache, thumbRevs } from "./search";
import { nothingToSelectText, pickIndexes, type SelectRule, selectedText } from "./selectLogic";
import { createStore, useStore } from "./store";

/**
 * 表示モード（G: グリッド、E: ルーペ、C: 比較表示、N: 選別表示、Shift + M: 地図、D: 現像）。比較表示・選別表示（LIB-03）は
 * state/compare.ts の openCompare・openSurvey で始める。地図（LIB-18）は library/MapView.tsx。
 */
export type Mode = "grid" | "loupe" | "compare" | "survey" | "map" | "develop";

/** ダイアログ（同時に 1 つ）。 */
export type DialogState =
  | { kind: "import" }
  // presetId は、最初に選ぶ書き出しプリセット（EXP-10。プリセットだけでは書き出せなかったとき。dialogs/exportRun.ts）。
  // destDir は、そのときに、書き出し先のないプリセットのためにその場で選んだ書き出し先（前回の書き出し先にしない）。
  | { kind: "export"; variantIds: VariantId[]; presetId?: string; destDir?: string }
  // 比較明・比較暗合成（DEV-34）: 選んだ写真と、最初に選ぶ比べ方。
  | { kind: "composite"; variantIds: VariantId[]; mode: CompositeMode }
  | { kind: "delete"; deleteKind: DeleteKind; variantIds: VariantId[] }
  | { kind: "paste_settings"; targets: VariantId[] }
  // 写す項目を選んで現像設定をコピーする（フィルムストリップの右クリック。DEV-30）。
  | { kind: "copy_settings"; variantId: VariantId }
  // 処理バージョンをまとめて最新に更新する（DATA-09。写真の右クリックのメニュー）。
  | { kind: "upgrade_process"; targets: VariantId[] }
  // 選んだ写真の現像設定をまとめて初期化する（写真の右クリックのメニュー）。
  | { kind: "reset_develop"; targets: VariantId[] }
  // XMP サイドカーの書き出し・読み込み（FILE-06。写真の右クリックのメニュー）。
  | { kind: "xmp_sidecar"; mode: "write" | "read"; targets: VariantId[] }
  // 外部エディタで編集（FILE-05。16bit TIFF を作って取り込み、OS の既定のアプリで開く）。
  | { kind: "external_edit"; variantId: VariantId }
  // スマートプレビュー（PRV-05）を作る・消す。
  | { kind: "smart_preview"; mode: "build" | "discard"; targets: VariantId[] }
  // 選んだ写真にまとめて自動補正を当てる（DEV-32。写真の右クリックのメニュー）。
  | { kind: "auto_tone"; targets: VariantId[] }
  | { kind: "settings"; tab?: "general" | "view" | "catalog" | "backup" | "about" }
  | { kind: "shortcuts" }
  // 選別支援（ORG-06。写真の右クリックのメニュー）。
  | { kind: "culling"; variantIds: VariantId[] }
  // GPX のログから位置を付ける（LIB-21。写真の右クリックのメニュー）。
  | { kind: "gpx"; variantIds: VariantId[] }
  // 撮影の統計（左のパネルの「カタログ」の「統計」）。
  | { kind: "stats" }
  | { kind: "close_failed"; failure: CloseFailure; quitting: boolean }
  // 書き出しの途中に終了しようとしたときの確認（終了すると書き出しを取り消す）。
  | { kind: "quit_while_exporting" }
  | { kind: "crash_reports"; reports: CrashReportSummary[] }
  // キーワード（LIB-09）: 作る（parentId の下）・名前の変更・移動・削除の確認。
  | { kind: "keyword"; mode: "create" | "rename" | "move"; keywordId?: KeywordId; parentId?: KeywordId | null }
  | { kind: "keyword_delete"; keywordId: KeywordId }
  // コレクション（LIB-10・LIB-11）: 作る（種類・親のセット・入れる写真）・名前の変更・移動・削除の確認・
  // スマートコレクションの条件の編集（collectionId がなければ新しく作る）・写真を入れる先を選ぶ。
  | {
      kind: "collection";
      mode: "create" | "rename" | "move";
      collectionKind?: CollectionKind;
      collectionId?: CollectionId;
      parentId?: CollectionId | null;
      variantIds?: VariantId[];
    }
  | { kind: "collection_delete"; collectionId: CollectionId }
  | { kind: "smart_collection"; collectionId?: CollectionId; parentId?: CollectionId | null }
  | { kind: "add_to_collection"; variantIds: VariantId[] }
  // 仮想コピー（LIB-13）の名前の変更。スタック（LIB-12）: 撮影時刻の間隔による自動スタック。
  | { kind: "virtual_copy_name"; variantId: VariantId }
  | { kind: "auto_stack" }
  // 撮影日時の一括修正（LIB-16）: 対象の写真と、基準の写真（表示中の写真）。
  | { kind: "capture_time"; variantIds: VariantId[]; current: VariantId | null }
  // 位置情報の後付け（LIB-21）: 対象の写真と、表示中の写真（今の位置を出す・その位置を入れる）。
  | { kind: "geotag"; variantIds: VariantId[]; current: VariantId | null }
  // アプリの中でのファイル操作（FILE-02）: 写真の移動（落とした先のフォルダ。null ならダイアログで選ぶ）・
  // 名前の変更・フォルダの作成（folderId の中へ）と名前の変更・フォルダの移動。見つからない写真（FILE-04）:
  // 候補を探して結び付け直す（null ならすべての見つからない写真）・フォルダの場所の指定し直し・写真の登録されて
  // いないフォルダをカタログから除く。
  | { kind: "move_files"; variantIds: VariantId[]; destFolder: FolderId | null }
  | { kind: "rename_files"; variantIds: VariantId[] }
  | { kind: "folder_name"; mode: "create" | "rename"; folderId: FolderId; currentName?: string }
  | { kind: "move_folder"; folderId: FolderId }
  | { kind: "relink"; variantIds: VariantId[] | null }
  | { kind: "relocate_folder"; folderId: FolderId }
  | { kind: "remove_folder"; folderId: FolderId }
  // カメラプロファイル・ルック（DEV-17）の一覧: 取り込み・詳細（説明・注意・著作権の表示）・除く。
  | { kind: "profiles" }
  // スナップショット（DEV-28）: 作る（今の状態か、履歴の項目 entryId の状態）・名前の変更。
  | {
      kind: "snapshot_name";
      mode: "create" | "rename";
      variantId: VariantId;
      snapshotId?: SnapshotId;
      entryId?: HistoryEntryId;
      currentName?: string;
    }
  // 現像プリセット（DEV-29）: 今の写真の設定から作る・今の設定で更新（含める項目を選ぶ）、選んだ写真に適用する。
  | { kind: "develop_preset"; mode: "create" | "update"; variantId: VariantId; presetId?: string }
  | { kind: "apply_preset"; targets: VariantId[]; presetId?: string }
  // プリセット（DEV-29・EXP-02）の名前の変更・フォルダへの移動・フォルダの名前の変更・削除の確認。
  | {
      kind: "preset_name";
      mode: "rename" | "move" | "rename_folder";
      presetKind: PresetKind;
      presetId?: string;
      folder?: string;
      currentName: string;
    }
  | { kind: "preset_delete"; presetKind: PresetKind; presetId: string; name: string };

export interface Toast {
  id: number;
  level: "info" | "success" | "warning" | "error";
  message: string;
  detail?: string;
}

export interface JobView {
  jobId: number;
  kind: JobKind;
  state: JobState;
  /** 段階（done・total はこの段階の数。null・省略は本体の処理）。 */
  stage?: JobStage | null;
  /** いま処理している（最後に処理した）もの。取り込みではファイルの名前。 */
  item?: string | null;
  done: number;
  total: number;
  message: string | null;
  /** 画面の表示名（「取り込み: 2024-05-01」など）。 */
  label: string;
}

export interface Selection {
  /** 選択中の variant（複数選択）。 */
  ids: VariantId[];
  /** 操作の対象（ルーペ・現像で表示する写真）。 */
  current: VariantId | null;
  /** current の検索結果の中の位置（不明なら null）。 */
  currentIndex: number | null;
  /** Shift で範囲を選ぶときの起点（位置。世代が変わると古くなりうるので、anchorId で確かめる）。 */
  anchorIndex: number | null;
  /** Shift で範囲を選ぶときの起点の写真（選ぶときに、今の世代の位置を求め直す）。 */
  anchorId: VariantId | null;
}

export interface AppState {
  /** 起動時のアプリの状態。 */
  status: AppStatus | null;
  /** 開いているカタログ。 */
  catalog: CatalogStatus | null;
  /** カタログを開けなかったとき（壊れている・他のアプリが使っているなど）。 */
  catalogError: { path: string; error: ErrorInfo } | null;
  /** 開いている途中のカタログ（起動時に前回のカタログを開く間など。画面は最初の画面を出さずに待つ）。 */
  catalogOpening: string | null;
  mode: Mode;
  filter: SearchFilter;
  sort: SearchSort;
  /** 今の検索結果（世代と件数。hidden は折りたたんだスタックの中に隠した写真の数。LIB-12）。 */
  search: { generation: number; count: number; hidden: number } | null;
  searching: boolean;
  selection: Selection;
  /** 評価・フラグ・カラーラベルを付けたら次の写真へ進む（LIB-05）。 */
  autoAdvance: boolean;
  dialog: DialogState | null;
  toasts: Toast[];
  jobs: Record<number, JobView>;
  /**
   * 写真ごとのサムネイル・プレビューの作り直し（ジョブではない。background_progress のイベント）の進み具合。
   * 並んでいるものがなければ null。上の帯とジョブの一覧に出す（dialogs/JobsIndicator.tsx）。
   */
  background: { done: number; total: number } | null;
  /**
   * サムネイルの新しい rev（thumbnail_updated のイベント）を id で引く、読み取り専用の見え方。中身は
   * state/search.ts の thumbRevs（Map）で、受け取るたびに複製しない（50 万件の取り込みで件数の 2 乗の手間に
   * しないため）。ルーペ（viewer/Loupe.tsx）が `s.thumbRevs[id]` で読む。
   */
  thumbRevs: Readonly<Record<VariantId, string | undefined>>;
  /** サムネイルの新しい rev の変化の通し番号（まとめて知らせるたびに増える。Grid・Filmstrip が描き直す）。 */
  thumbRevsVersion: number;
  /**
   * 現像設定のコピー（DEV-30）。`groups` はコピーのダイアログ（フィルムストリップの右クリックの「現像設定を
   * コピー…」）で選んだ写す項目で、あれば貼り付けでダイアログを出さずにその項目を写す（Lightroom と同じ）。
   * ショートカット・現像の画面の「設定をコピー」では入れない（貼り付けのダイアログで選ぶ）。
   */
  clipboard: { settings: DevelopSettings; from: VariantId; groups?: SettingGroups } | null;
  /** フォルダの一覧を読み直す合図（取り込み・削除の後に増える）。 */
  foldersVersion: number;
  /** variant の詳細を読み直す合図（評価・キャプション・現像設定の変更）。 */
  detailsVersion: number;
  /** キーワード・コレクションの一覧と、写真のキーワードを読み直す合図（LIB-09〜11。それらの変更・削除の後に増える）。 */
  organizeVersion: number;
  /** 撮影日時の変化の通し番号（catalog_changed の capture_time で増える。タイムラインの読み直し。ORG-01・LIB-16）。 */
  captureTimeVersion: number;
  /** 写真の位置の変化の通し番号（catalog_changed の location・imported・file_status で増える。地図のまとまりの読み直し。LIB-18）。 */
  locationVersion: number;
  /**
   * ターゲットコレクション（B キーで選んだ写真を入れる・外す手動のコレクション。LIB-10）。カタログごとに
   * ブラウザに保存する（state/organize.ts）。
   */
  targetCollection: CollectionId | null;
}

export const DEFAULT_SORT: SearchSort = { key: "capture_time", direction: "ascending" };

/** ターゲットコレクションを保存する鍵（カタログごと。コレクションの ID はカタログの中だけで意味を持つ）。 */
export function targetCollectionKey(catalogPath: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < catalogPath.length; i++) {
    h ^= catalogPath.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `genzo.library.targetCollection.${(h >>> 0).toString(16).padStart(8, "0")}`;
}

function loadTargetCollection(catalogPath: string): CollectionId | null {
  try {
    const v = localStorage.getItem(targetCollectionKey(catalogPath));
    const n = v === null ? NaN : Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

const AUTO_ADVANCE_KEY = "genzo.autoAdvance";

function loadAutoAdvance(): boolean {
  try {
    return localStorage.getItem(AUTO_ADVANCE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * サムネイルの新しい rev の見え方（AppState.thumbRevs）。`[id]` で thumbRevs（Map）を引く（複製しない。
 * 書き込みはしない）。
 */
const thumbRevsView: Readonly<Record<VariantId, string | undefined>> = new Proxy(
  Object.create(null) as Record<VariantId, string | undefined>,
  {
    get: (_target, key) => (typeof key === "string" ? thumbRevs.get(Number(key)) : undefined),
  },
);

export const appStore = createStore<AppState>({
  status: null,
  catalog: null,
  catalogError: null,
  catalogOpening: null,
  mode: "grid",
  filter: {},
  sort: DEFAULT_SORT,
  search: null,
  searching: false,
  selection: { ids: [], current: null, currentIndex: null, anchorIndex: null, anchorId: null },
  autoAdvance: typeof localStorage === "undefined" ? false : loadAutoAdvance(),
  dialog: null,
  toasts: [],
  jobs: {},
  background: null,
  thumbRevs: thumbRevsView,
  thumbRevsVersion: 0,
  clipboard: null,
  foldersVersion: 0,
  detailsVersion: 0,
  organizeVersion: 0,
  captureTimeVersion: 0,
  locationVersion: 0,
  targetCollection: null,
});

// サムネイルの新しい rev は、まとめて（1 フレームに 1 回）知らせる。ルーペの `s.thumbRevs[id]` の購読も
// これで読み直す。
thumbRevs.subscribe(() => appStore.set({ thumbRevsVersion: thumbRevs.version }));

/** アプリの状態の一部を購読する。 */
export function useApp<T>(selector: (s: AppState) => T, equal?: (a: T, b: T) => boolean): T {
  return useStore(appStore, selector, equal);
}

// ---------------------------------------------------------------------------
// 通知
// ---------------------------------------------------------------------------

let toastSeq = 0;
const TOAST_MS: Record<Toast["level"], number> = {
  info: 4000,
  success: 4000,
  warning: 8000,
  error: 12000,
};

function notify(level: Toast["level"], message: string, detail?: string): void {
  const id = ++toastSeq;
  appStore.set((s) => ({ toasts: [...s.toasts.slice(-4), { id, level, message, detail }] }));
  setTimeout(() => dismissToast(id), TOAST_MS[level]);
}

function dismissToast(id: number): void {
  appStore.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

/** 失敗を通知する（取り消し・古い世代は通知しない）。 */
function reportError(e: unknown, context?: string): void {
  const err = toApiError(e);
  if (err.kind === "cancelled" || err.kind === "stale") return;
  console.error(context ?? "エラー", err.info);
  notify("error", context ? `${context}: ${err.info.message}` : err.info.message, err.info.hint ?? undefined);
}

// ---------------------------------------------------------------------------
// ジョブ
// ---------------------------------------------------------------------------

export const JOB_LABEL: Record<JobKind, string> = {
  import: "取り込み",
  export: "書き出し",
  regenerate_previews: "プレビューの作り直し",
  integrity_check: "カタログの詳細チェック",
  reresolve_capture_times: "撮影日時の推定し直し",
  collect_garbage: "キャッシュの整理",
  hash_files: "内容のハッシュの計算",
  move_files: "写真の移動",
  check_missing: "見つからない写真の確認",
  find_relink_candidates: "再リンクの候補の探索",
  video_proxy: "再生用のファイルの作成",
  composite: "合成",
  auto_tone: "自動補正",
  video_frame: "動画からの静止画の切り出し",
  culling_assist: "選別支援",
};

const jobWaiters = new Map<number, ((info: JobInfo) => void)[]>();
/**
 * 画面が待ったジョブ（actions.waitJob。結果は待っている側が知らせる）。終わった後も覚えておく（待っている側の
 * 問い合わせが先に終わっても、job_finished のイベントで重ねて知らせないため）。カタログを開く・閉じると忘れる。
 */
const attendedJobs = new Set<number>();

/** ジョブを登録する（進捗の表示に使う）。 */
function trackJob(jobId: number, kind: JobKind, label?: string): void {
  appStore.set((s) => ({
    jobs: {
      ...s.jobs,
      [jobId]: s.jobs[jobId] ?? {
        jobId,
        kind,
        state: "running",
        done: 0,
        total: 0,
        message: null,
        label: label ?? JOB_LABEL[kind],
      },
    },
  }));
}

/** ジョブが終わるのを待って、結果を返す。 */
function waitJob(jobId: number): Promise<JobInfo> {
  attendedJobs.add(jobId);
  return new Promise((resolve, reject) => {
    const list = jobWaiters.get(jobId) ?? [];
    list.push(resolve);
    jobWaiters.set(jobId, list);
    // 既に終わっていたら（イベントを取りこぼした場合も）、状態を問い合わせる。
    core
      .job(jobId)
      .then((info) => {
        if (info.state !== "running") finishJob(info);
      })
      .catch(reject);
  });
}

function finishJob(info: JobInfo): void {
  const waiters = jobWaiters.get(info.job_id);
  jobWaiters.delete(info.job_id);
  appStore.set((s) => {
    const cur = s.jobs[info.job_id];
    if (!cur) return {};
    return {
      jobs: {
        ...s.jobs,
        [info.job_id]: { ...cur, state: info.state, done: info.done, total: info.total },
      },
    };
  });
  for (const w of waiters ?? []) w(info);
  // 終わったジョブは少し後に一覧から消す。ジョブの番号はカタログごとに 1 から数え直すので、その間にカタログを
  // 切り替えていたら消さない（新しいカタログの同じ番号のジョブを消さないように。一覧はカタログの開閉で空になる）。
  const session = catalogSession;
  setTimeout(() => {
    if (session !== catalogSession) return;
    appStore.set((s) => {
      const cur = s.jobs[info.job_id];
      if (!cur || cur.state === "running") return {};
      const { [info.job_id]: _removed, ...rest } = s.jobs;
      return { jobs: rest };
    });
  }, 6000);
}

// ---------------------------------------------------------------------------
// 検索・選択
// ---------------------------------------------------------------------------

let searchSeq = 0;

/** Shift で範囲を選ぶときの件数の上限（**仮置き**: 10,000。コマンドの大きさと応答の時間のため）。 */
export const MAX_RANGE_SELECTION = 10_000;

/**
 * 取り込み中に、検索結果（search_updated）・フォルダ・カタログの件数・絞り込みの候補を読み直す間隔（ms。
 * **仮置き**: 1 秒）。コアは取り込みの 64 件ごとに新しい世代とカタログの変更を知らせるので、そのたびに
 * 読み直すと、表示の作り直し（件数が変わると仮想スクロールの配置の計算もし直す）と、カタログの Mutex を
 * 取り込みと取り合う要求が増える。
 */
export const IMPORT_REFRESH_MS = 1000;

/** 間隔 `ms` に 1 回までにまとめて呼ぶ（間隔が空いていればすぐ、間隔の中なら間隔の終わりに 1 回）。 */
class Throttle {
  private last = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly ms: number,
    private readonly run: () => void,
  ) {}

  request(): void {
    // 時計が戻っても、間隔より長くは待たない。
    const wait = Math.min(this.ms, this.last + this.ms - Date.now());
    if (wait <= 0) this.fire();
    else if (this.timer === null) this.timer = setTimeout(() => this.fire(), wait);
  }

  /** すぐ呼ぶ（待たせている分もまとめて）。 */
  fire(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.last = Date.now();
    this.run();
  }

  /** 待たせている分があれば、すぐ呼ぶ。 */
  flush(): void {
    if (this.timer !== null) this.fire();
  }

  /** 待たせている分を、ほかで済ませた（今呼んだことにして、次は間隔の後にする）。 */
  done(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.last = Date.now();
  }

  /** 待たせている分を捨て、間隔を数え直す（カタログを開いた・閉じたとき）。 */
  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.last = Number.NEGATIVE_INFINITY;
  }
}

/** 取り込みのジョブが実行中か。 */
function importRunning(): boolean {
  return Object.values(appStore.get().jobs).some((j) => j.kind === "import" && j.state === "running");
}

/** 使うのを待たせている新しい世代（取り込み中の search_updated。searchThrottle が使う）。 */
let pendingSearch: { generation: number; count: number; hidden?: number } | null = null;

const searchThrottle = new Throttle(IMPORT_REFRESH_MS, () => {
  const p = pendingSearch;
  pendingSearch = null;
  if (p && applySearch(p)) void relocateSelection();
});

/** 新しい世代の検索結果にする（今より新しい世代のときだけ。したら true）。 */
function applySearch(r: { generation: number; count: number; hidden?: number }): boolean {
  if (r.generation <= searchCache.generation) return false;
  searchCache.reset(r.generation, r.count);
  appStore.set({ search: { generation: r.generation, count: r.count, hidden: r.hidden ?? 0 } });
  return true;
}

/** 新しい世代の知らせ（search_updated）。取り込み中は IMPORT_REFRESH_MS に 1 回にまとめる。 */
function searchUpdated(generation: number, count: number, hidden = 0): void {
  if (generation <= searchCache.generation || (pendingSearch && generation <= pendingSearch.generation)) return;
  pendingSearch = { generation, count, hidden };
  if (importRunning()) searchThrottle.request();
  else searchThrottle.fire();
}

// 待たせている間に今の世代の range が stale になった（コアは次の世代に進んでいる。選択などの操作が読もうと
// した）: 待たせている世代をすぐ使う（読み込みの続きは searchCache.items が新しい世代で読み直す）。
searchCache.onStale = () => {
  if (pendingSearch) searchThrottle.fire();
};

/** 今の条件で検索し直す（選択中の写真の位置を求め直す）。 */
async function runSearch(): Promise<void> {
  const seq = ++searchSeq;
  const { filter, sort } = appStore.get();
  appStore.set({ searching: true });
  try {
    const r = await core.search(filter, sort);
    if (seq !== searchSeq) return;
    // 応答より新しい世代（コアは search の直後に、次の世代の search_updated を送りうる。イベントとコマンドの
    // 応答は別の経路なので、イベントが先に届くことがある）を既に受け取っていれば、そちらのままにする。古い世代に
    // 戻すと、コアは今の世代以外の range を stale にするので、一覧が空のまま止まる。同じ世代なら、イベントで
    // 同じ結果にしてあるので、キャッシュを捨て直さない。コアの世代は 1 つのコアの中で増え続ける（別の
    // カタログを開いたときは catalogOpened が 0 に戻す）。取り込み中に待たせている世代が応答より新しければ、
    // そちらを使う（古ければ捨てる）。
    const pending = pendingSearch;
    pendingSearch = null;
    if (applySearch(pending && pending.generation > r.generation ? pending : r)) searchThrottle.done();
    appStore.set({ searching: false });
    await relocateSelection();
  } catch (e) {
    if (seq === searchSeq) appStore.set({ searching: false });
    reportError(e, "検索できません");
  }
}

/**
 * 選択中の写真の位置を、今の世代で求め直す（見つからなければ選択を外す）。
 *
 * 選択は表示している写真だけにする（LIB-12。docs/04 の 3.10 節・決定事項 No.86）: 複数選択のうち、今の結果に
 * 出ていない写真（折りたたんだスタックに隠れた写真・絞り込みで外れた写真）を選択から外す（評価・ラベル・
 * キーワード・削除などが、画面に見えない写真に付かないように）。表示中の写真が折りたたんだスタックに隠れたら、
 * そのスタックの代表（結果に出ている 1 枚。ふつうは一番上）を選ぶ。
 */
async function relocateSelection(): Promise<void> {
  const sel = appStore.get().selection;
  if (sel.current === null) {
    // 選択がなければ先頭を選ぶ（ルーペ・現像で写真がない状態を避ける）。
    if (searchCache.count > 0 && appStore.get().mode !== "grid") await selectIndex(0);
    return;
  }
  const current = sel.current;
  // 問い合わせている間に選び直されていたら、その選択のままにする（前の写真の位置を、別の写真の位置として
  // 書かない。外れたときの選び直し・選択の解除もしない）。
  const changed = () => {
    const now = appStore.get().selection;
    return now.current !== current || now.ids !== sel.ids;
  };
  try {
    const r = await core.indexOf(current);
    if (r.generation !== searchCache.generation || changed()) return;
    const generation = r.generation;
    // 複数選択なら、結果に出ている写真だけを残す（表示中の写真が出ていれば、それも含まれる）。
    let ids = sel.ids;
    if (ids.some((id) => id !== current)) {
      const shown = await core.shownVariants(ids);
      if (shown.generation !== generation || searchCache.generation !== generation || changed()) return;
      ids = shown.variant_ids;
    }
    if (r.index === null) {
      // 折りたたんだスタックに隠れた: その代表を選ぶ（ほかの選択は、結果に出ているものを残す）。
      const rep = await stackRepresentative(current, generation);
      if (searchCache.generation !== generation || changed()) return;
      if (rep !== null) {
        const loaded = searchCache.getLoadedById(rep.id);
        if (loaded) rememberSelected([loaded]);
        appStore.set({
          selection: {
            ids: ids.includes(rep.id) ? ids : [...ids, rep.id],
            current: rep.id,
            currentIndex: rep.index,
            anchorIndex: rep.index,
            anchorId: rep.id,
          },
        });
        return;
      }
      // 絞り込みで外れた。ルーペ・現像では近い位置の写真に移る。
      const fallback =
        sel.currentIndex !== null ? Math.min(sel.currentIndex, searchCache.count - 1) : -1;
      if (fallback >= 0 && appStore.get().mode !== "grid") await selectIndex(fallback);
      else
        appStore.set((s) => ({
          selection: { ...s.selection, current: null, currentIndex: null, ids: [] },
        }));
      return;
    }
    const index = r.index;
    const narrowed = ids;
    appStore.set((s) =>
      s.selection.current !== current
        ? {}
        : {
            selection: {
              ...s.selection,
              ids: narrowed,
              currentIndex: index,
              // 範囲の起点が表示中の写真なら、その位置も合わせる。
              anchorIndex: s.selection.anchorId === current ? index : s.selection.anchorIndex,
            },
          },
    );
  } catch (e) {
    if (!isStale(e)) reportError(e);
  }
}

/**
 * 結果に出ていない写真 `id` が、折りたたんだスタックに入っていれば、そのスタックの代表（結果に出ている 1 枚）と
 * その位置（なければ null）。隠した写真がない結果（スタックがない・すべて展開する条件）では問い合わせない。
 */
async function stackRepresentative(id: VariantId, generation: number): Promise<{ id: VariantId; index: number } | null> {
  if ((appStore.get().search?.hidden ?? 0) === 0) return null;
  const stack = (await core.variantStacks([id]))[0];
  if (!stack || !stack.collapsed) return null;
  const shown = await core.shownVariants(stack.members);
  const rep = shown.variant_ids[0];
  if (shown.generation !== generation || rep === undefined) return null;
  const at = await core.indexOf(rep);
  return at.generation === generation && at.index !== null ? { id: rep, index: at.index } : null;
}

/**
 * 写真を id で選ぶ（選択をその 1 枚にし、今の世代の位置を求める）。スタック・仮想コピーの操作の後に、
 * 一番上の写真・作った仮想コピーを選ぶのに使う（呼ぶ前に runSearch で、その操作を反映した世代にしておくこと。
 * 結果にない写真は、グリッドでは選択を外す）。
 */
async function selectById(id: VariantId): Promise<void> {
  selectSeq++;
  const known = searchCache.getLoadedById(id);
  if (known) rememberSelected([known]);
  appStore.set({ selection: { ids: [id], current: id, currentIndex: null, anchorIndex: null, anchorId: id } });
  await relocateSelection();
}

/**
 * 選択を `ids` にし、表示中の写真を `current` にする（比較表示・選別表示が、作業中の写真・並べる写真を決める。
 * LIB-03）。`current` は選択に含める。位置は今の世代で求め直す（結果に出ていない写真は選択から外れる。
 * relocateSelection）。
 */
async function selectIds(ids: readonly VariantId[], current: VariantId): Promise<void> {
  selectSeq++;
  const list = ids.includes(current) ? [...ids] : [current, ...ids];
  const items: VariantSummary[] = [];
  for (const id of list) {
    const v = searchCache.getLoadedById(id);
    if (v) items.push(v);
  }
  rememberSelected(items);
  const at = searchCache.findLoaded(current);
  appStore.set({
    selection: {
      ids: list,
      current,
      currentIndex: at >= 0 ? at : null,
      anchorIndex: at >= 0 ? at : null,
      anchorId: current,
    },
  });
  await relocateSelection();
}

/**
 * `from` から `to` までの範囲の項目を集める（大きすぎる範囲は `to` の側から 10,000 件まで。`to` は必ず
 * 含める）。
 */
async function rangeItems(from: number, to: number): Promise<VariantSummary[]> {
  const [a, end] =
    from <= to
      ? [Math.max(from, to - (MAX_RANGE_SELECTION - 1)), to]
      : [to, Math.min(from, to + (MAX_RANGE_SELECTION - 1))];
  // 今の世代の項目だけを使う（キャッシュのページの数には上限があるので、読んだ値をそのまま使う）。
  return searchCache.items(a, end + 1);
}

/**
 * 写真 `id` の今の世代の位置（`hint` の位置にその写真があればそこ。なければ index_of で求める）。検索結果に
 * ない・求められなければ null。コアが、待たせている新しい世代（取り込み中の間引き）に進んでいれば、その世代に
 * してから使う。
 */
async function locate(id: VariantId, hint: number | null): Promise<number | null> {
  if (hint !== null && hint >= 0 && hint < searchCache.count && (await searchCache.fetch(hint))?.variant_id === id) {
    return hint;
  }
  const r = await core.indexOf(id).catch(() => null);
  if (!r) return null;
  if (r.generation !== searchCache.generation && pendingSearch?.generation === r.generation) searchThrottle.fire();
  return r.generation === searchCache.generation ? r.index : null;
}

/**
 * 表示中の写真を変えずに、選択に足す・選択から外す（ルーペ・現像のフィルムストリップの Ctrl / ⌘・Shift +
 * クリック）。`extend` なら表示中の写真からその写真までの範囲を足し、そうでなければその写真を足す・外す
 * （表示中の写真は外さない。外すと、表示中の写真が選択に入っていない状態になる）。
 */
/**
 * 選ぶ操作（selectIndex・selectAll・selectNone）の通し番号。ページの読み込みを待つ間に新しい選ぶ操作が
 * あれば、古い操作の結果で選択を上書きしない（素早く送ったときに前の写真に戻らないように）。
 */
let selectSeq = 0;

async function changeSelectionKeepingCurrent(
  index: number,
  item: VariantSummary,
  extend: boolean,
  seq: number,
): Promise<boolean> {
  const id = item.variant_id;
  const sel = appStore.get().selection;
  if (!extend && id === sel.current) return false;
  let addedItems = [item];
  if (extend && sel.current !== null) {
    // 範囲の起点（表示中の写真）は、今の世代の位置で求める（currentIndex は世代が変わった直後は古い）。
    // 分からなければ（結果から外れた）、範囲ではなくその写真だけを足す。
    const generation = searchCache.generation;
    const start = await locate(sel.current, sel.currentIndex);
    if (start !== null) {
      // 起点を求める間に世代が変わったら、クリックした写真の位置も求め直す。
      const target = searchCache.generation === generation ? index : await locate(id, index);
      if (target === null) return false;
      addedItems = await rangeItems(start, target);
    }
  }
  if (seq !== selectSeq) return false;
  rememberSelected(addedItems);
  const added = addedItems.map((v) => v.variant_id);
  appStore.set((s) => {
    const cur = s.selection;
    // 表示中の写真は、常に選択に含める。
    const base = cur.current !== null && !cur.ids.includes(cur.current) ? [cur.current, ...cur.ids] : cur.ids;
    if (!extend && base.includes(id)) {
      if (id === cur.current) return {};
      return { selection: { ...cur, ids: base.filter((x) => x !== id) } };
    }
    const has = new Set(base);
    return { selection: { ...cur, ids: [...base, ...added.filter((x) => !has.has(x))] } };
  });
  return true;
}

/**
 * 位置で選ぶ（`extend`: Shift で範囲、`toggle`: Ctrl / ⌘ で追加・解除）。
 *
 * グリッドでは、操作の対象（current）もその写真に移る。`keepCurrent`（ルーペ・現像のフィルムストリップ）
 * なら、Ctrl / ⌘・Shift では選択だけを変え、表示中の写真（current）は変えない（Lightroom と同じ。Shift の
 * 範囲の起点は表示中の写真）。表示中の写真が移ると、現像の画面がその写真を開き直し、「選んだ…に同期」の
 * コピー元が最後にクリックした写真に入れ替わって、現像していた写真を上書きしてしまうため。修飾キーなしの
 * クリックは、どちらでもその写真を表示し、選択をその 1 枚にする。
 *
 * `expect` はクリックしたセルに出していた写真（グリッド・フィルムストリップ。Shift + クリックを含む）。セルは
 * 新しい世代のページが届くまで古い世代の項目を出すので、今の世代のその位置が別の写真なら、その写真の位置を
 * 求め直して選ぶ（見つからなければ選ばない）。範囲の起点も、起点の写真（anchorId・表示中の写真）の今の世代の
 * 位置で求める。
 *
 * 戻り値は選んだ（選択を変えた）か。選べなかったとき（写真が見つからない・読めない）は false。
 */
/** 最後に始めた選ぶ操作（表示の切り替えが、選んでいる途中の結果を待つため）。 */
let pendingSelect: Promise<unknown> = Promise.resolve();

function selectIndex(
  index: number,
  opts: { extend?: boolean; toggle?: boolean; keepCurrent?: boolean; expect?: VariantId } = {},
): Promise<boolean> {
  const p = selectIndexNow(index, opts);
  pendingSelect = p.catch(() => undefined);
  return p;
}

async function selectIndexNow(
  index: number,
  opts: { extend?: boolean; toggle?: boolean; keepCurrent?: boolean; expect?: VariantId },
): Promise<boolean> {
  if (index < 0 || index >= searchCache.count) return false;
  const seq = ++selectSeq;
  const superseded = () => seq !== selectSeq;
  let item = await searchCache.fetch(index);
  if (superseded()) return false;
  if (opts.expect !== undefined && item?.variant_id !== opts.expect) {
    const at = await locate(opts.expect, null);
    if (at === null || superseded()) return false;
    index = at;
    item = await searchCache.fetch(index);
    if (item?.variant_id !== opts.expect || superseded()) return false;
  }
  if (!item) return false;
  const id = item.variant_id;
  const sel = appStore.get().selection;
  if (opts.keepCurrent && sel.current !== null && (opts.extend || opts.toggle)) {
    return changeSelectionKeepingCurrent(index, item, !!opts.extend, seq);
  }
  if (opts.extend && sel.anchorIndex !== null) {
    // 範囲の起点は、起点の写真の今の世代の位置（結果から外れていれば、操作の対象の写真だけ）。
    const generation = searchCache.generation;
    const anchor = sel.anchorId !== null ? await locate(sel.anchorId, sel.anchorIndex) : sel.anchorIndex;
    if (searchCache.generation !== generation) {
      // 起点を求める間に世代が変わった: 操作の対象の位置も求め直す。
      const at = await locate(id, index);
      if (at === null) return false;
      index = at;
    }
    const from = anchor ?? index;
    // 範囲の項目を集める（大きすぎる範囲は、操作の対象（index）の側から 10,000 件まで。対象は必ず含める）。
    const items = await rangeItems(from, index);
    if (superseded()) return false;
    rememberSelected(items);
    appStore.set({
      selection: {
        ids: items.map((v) => v.variant_id),
        current: id,
        currentIndex: index,
        anchorIndex: from,
        anchorId: anchor === null ? id : sel.anchorId,
      },
    });
    return true;
  }
  rememberSelected([item]);
  if (opts.toggle) {
    const has = sel.ids.includes(id);
    const ids = has ? sel.ids.filter((x) => x !== id) : [...sel.ids, id];
    appStore.set({
      selection: {
        ids,
        current: has ? (ids[ids.length - 1] ?? null) : id,
        currentIndex: has ? null : index,
        anchorIndex: index,
        anchorId: id,
      },
    });
    if (has) await relocateSelection();
    return true;
  }
  appStore.set({ selection: { ids: [id], current: id, currentIndex: index, anchorIndex: index, anchorId: id } });
  return true;
}

// ---------------------------------------------------------------------------
// 選択中の写真の概要
// ---------------------------------------------------------------------------

/** 選択中の写真の概要のうち、覚えておくもの。 */
export type SelectedSummary = Pick<VariantSummary, "variant_id" | "kind" | "file_name">;

/**
 * 選択中の写真（選択の集合と表示中の写真）の概要（選んだときの項目から）。検索結果のキャッシュのページは上限で
 * 捨てるので、選んだ写真の種類（動画か）をページとは別に覚えておく（現像設定のコピー・貼り付けで、動画に
 * 既定の設定を写さないため）。選択から外れたものは、選択が変わったときに捨てる。
 */
const selectedSummaries = new Map<VariantId, SelectedSummary>();

function rememberSelected(items: Iterable<VariantSummary>): void {
  for (const v of items) {
    selectedSummaries.set(v.variant_id, { variant_id: v.variant_id, kind: v.kind, file_name: v.file_name });
  }
}

let lastSelection = appStore.get().selection;
appStore.subscribe(() => {
  const sel = appStore.get().selection;
  if (sel === lastSelection) return;
  lastSelection = sel;
  if (selectedSummaries.size === 0) return;
  const keep = new Set(sel.ids);
  if (sel.current !== null) keep.add(sel.current);
  for (const id of [...selectedSummaries.keys()]) if (!keep.has(id)) selectedSummaries.delete(id);
});

/**
 * 写真の種類（読み込み済みの検索結果・選んだときの項目から。どちらにもなければコアに問い合わせる）。読めなければ
 * 例外（呼び出し元が知らせる）。
 */
async function kindOf(id: VariantId): Promise<AssetKind> {
  const known = searchCache.getLoadedById(id)?.kind ?? selectedSummaries.get(id)?.kind;
  if (known) return known;
  return (await core.variantDetails(id)).summary.kind;
}

/**
 * `ids` のうち、動画と分かっているものの数（読み込み済みの検索結果・選んだときの項目から。コアには問い合わせない。
 * 書き出しのダイアログの注意書き（EXP-05）に使う）。
 */
function knownVideoCount(ids: readonly VariantId[]): number {
  let n = 0;
  for (const id of new Set(ids)) {
    const kind = searchCache.getLoadedById(id)?.kind ?? selectedSummaries.get(id)?.kind;
    if (kind === "video") n += 1;
  }
  return n;
}

/**
 * 写真の現像設定をコピーする（Ctrl / ⌘ + Shift + C。DEV-30）。動画には現像設定がない（コアは既定の設定を返し、
 * 貼り付けると貼り付け先を既定に戻してしまう）ので、種類を確かめてからコピーする。`latest` は現像中の写真なら
 * 画面の最新の値（送信前を含む）。コピーしたら true。
 */
async function copySettingsOf(id: VariantId, latest: DevelopSettings | null): Promise<boolean> {
  try {
    if ((await kindOf(id)) === "video") {
      notify("info", "動画の設定はコピーできません");
      return false;
    }
    const settings = latest ?? (await core.copySettings(id));
    appStore.set({ clipboard: { settings, from: id } });
    notify("info", "現像設定をコピーしました");
    return true;
  } catch (e) {
    reportError(e, "現像設定をコピーできません");
    return false;
  }
}

/** 前後の写真へ（`delta` は -1 / +1 など）。 */
async function moveSelection(delta: number): Promise<void> {
  const { currentIndex } = appStore.get().selection;
  const base = currentIndex ?? (delta > 0 ? -1 : searchCache.count);
  const next = Math.max(0, Math.min(searchCache.count - 1, base + delta));
  if (next !== currentIndex) await selectIndex(next);
}

/**
 * 選択中のすべてを操作の対象にする表示か（グリッドと地図（LIB-18。フィルムストリップで選んだ写真））。操作の対象
 * （targets）・右のパネルのまとめての編集（MetadataPanel）・「自動で次へ」で同じ判定を使う（食い違うと、右のパネルが
 * 1 枚の値を出したまま、選んだすべてに書いてしまう）。
 */
export function selectsMany(mode: Mode): boolean {
  return mode === "grid" || mode === "map";
}

/** 操作の対象: グリッド・地図では選択中のすべて（selectsMany）、ルーペ・現像では表示中の 1 枚。 */
function targets(): VariantId[] {
  const { mode, selection } = appStore.get();
  if (selectsMany(mode)) {
    return selection.ids.length > 0 ? selection.ids : selection.current !== null ? [selection.current] : [];
  }
  return selection.current !== null ? [selection.current] : [];
}

/**
 * 現像設定の貼り付け（Ctrl / ⌘ + Shift + V・現像の画面の「貼り付け」）の対象: グリッドでは targets() と同じ。
 * ルーペ・現像では、表示中の写真とフィルムストリップで選んだ写真のすべて。
 *
 * 評価・フラグなどと違い、ルーペ・現像でも選択中のすべてにする: ショートカットの一覧（「現像設定を貼り付け
 * （選んだ写真へ）」）とグリッドでの動きに合わせ、Lightroom のように、フィルムストリップで選んだ写真へまとめて
 * 写せるようにするため（表示中の 1 枚だけにしたいときは、普通のクリックで選び直す）。どの写真に写すかは
 * 貼り付けのダイアログに枚数を出して確かめてもらい、コピー元の写真はダイアログで除く（pasteLogic.ts の
 * preparePasteTargets）。
 */
function pasteTargets(): VariantId[] {
  const { mode, selection } = appStore.get();
  if (selectsMany(mode) || selection.current === null) return targets();
  return selection.ids.includes(selection.current) ? selection.ids : [selection.current, ...selection.ids];
}

/** 評価・フラグ・カラーラベルを付けた後（「自動で次へ」がオンなら次の写真へ）。 */
/**
 * 表示の切り替え（setMode・openInLoupe・カタログの開閉）の通し番号。写真を選んでから切り替えるとき、選び
 * 終わるまでに新しい切り替えがあれば、古い切り替えを行わない。
 */
let modeSeq = 0;

/**
 * 選別の操作（評価・フラグ・カラーラベル）の列。前の操作と「自動で次へ」が済んでから、次の操作の対象を決める
 * （素早く続けて押したとき、同じ写真に付けて 2 枚進んだり、評価の順が入れ替わったりしないように）。
 */
let markQueue: Promise<void> = Promise.resolve();

/**
 * 選別の操作を列に入れる（`run` は自分の番が来てから対象を決める）。列に入れた後でカタログを切り替えたら
 * 行わない（新しいカタログの選択に、前のカタログで押した操作を付けないように）。
 */
function enqueueMark<T>(run: () => Promise<T>): Promise<T | undefined> {
  const session = catalogSession;
  const guarded = (): Promise<T | undefined> => (session === catalogSession ? run() : Promise.resolve(undefined));
  const next = markQueue.then(guarded, guarded);
  markQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** 選別表示で、作業中の写真を次の枠へ移す処理（state/compare.ts が登録する。互いに取り込み合わないように）。 */
let surveyStep: (() => void) | null = null;

/** 選別表示の「付けて次へ」で使う、次の枠へ移す処理を登録する（state/compare.ts）。 */
export function registerSurveyStep(step: () => void): void {
  surveyStep = step;
}

/**
 * 印を付けた後: 「自動で次へ」がオンか、`advance`（Shift を押しながらのキー。付けて次へ）なら次の写真へ進む。
 *
 * `from` は、印を付け始めたときの表示中の写真。コアの応答を待つ間に利用者が別の写真へ移っていたら進まない
 * （移った先の、まだ印を付けていない写真を飛ばさないように）。
 */
async function afterMark(advance: boolean, from: VariantId | null): Promise<void> {
  const s = appStore.get();
  if (!advance && !s.autoAdvance) return;
  if (s.selection.current !== from) return;
  // 比較表示・選別表示では「自動で次へ」は働かない（表示中の写真は作業中の面・枠の写真なので。決定事項ログ
  // No.115・116）。選別表示の「付けて次へ」は、作業中の写真を次の枠へ移す。比較表示では進まない。
  if (s.mode === "loupe" || s.mode === "develop") await moveSelection(1);
  else if (selectsMany(s.mode) && s.selection.ids.length <= 1) await moveSelection(1);
  else if (s.mode === "survey" && advance) surveyStep?.();
}

/** 印を付けるときの指定。 */
export interface MarkOptions {
  /** 付けたら次の写真へ進む（「自動で次へ」が切でも。Shift を押しながらのキー）。 */
  advance?: boolean;
}

/** 選別の印の取り消し・やり直しの履歴（state/markLogic.ts。カタログを開く・閉じると忘れる）。 */
const markHistory = new MarkHistory();

/** 選別の印の履歴を忘れる（カタログを開く・閉じるとき。テストからも使う）。 */
export function forgetMarkHistory(): void {
  markHistory.clear();
}

/** 今のカタログが、呼んだときのカタログのままかを調べる関数（開く・閉じるたびに catalogSession が増える）。 */
function sameCatalog(): () => boolean {
  const session = catalogSession;
  return () => session === catalogSession;
}

/** 印を書く（コアの 1 回の書き込み）。 */
async function writeMark(kind: MarkKind, ids: VariantId[], value: MarkValue): Promise<void> {
  if (ids.length === 0) return;
  if (kind === "rating") await core.setRating(ids, value as Rating);
  else if (kind === "flag") await core.setFlag(ids, value as Flag);
  else {
    await core.setColorLabel(ids, value as ColorLabel | null);
    for (const id of ids) writtenColorLabels.set(id, value as ColorLabel | null);
  }
}

/**
 * 印を付ける: 変える前の値をコアから読み、書いて、変わった写真を履歴に積む。`next` が関数なら写真ごとの値
 * （評価の上げ下げ。変わる写真だけを値ごとにまとめて書く）、値ならすべての対象にその値を書く。書けたら true
 * （失敗は知らせて false。「付けて次へ」は書けたときだけ進む）。
 *
 * 値ごとの書き込みは別々のコマンドなので、途中で失敗したら、書けた分だけを履歴に積む（書けた分を取り消せる
 * ように）。
 */
async function mark(
  kind: MarkKind,
  ids: VariantId[],
  next: MarkValue | ((m: VariantMarks) => MarkValue),
  opts: MarkOptions = {},
): Promise<boolean> {
  if (ids.length === 0) return false;
  // コアの応答を待つ間にカタログを閉じた・切り替えたら、そこでやめる（前のカタログの写真の id を新しいカタログに
  // 書かない・新しいカタログの履歴に前のカタログの変更を積まない）。
  const live = sameCatalog();
  const from = appStore.get().selection.current;
  try {
    const before = await core.variantMarks(ids);
    if (!live()) return false;
    const perPhoto = typeof next === "function";
    const edit = editOf(kind, before, perPhoto ? next : () => next);
    if (!perPhoto) await writeMark(kind, ids, next);
    else if (edit) {
      const written: VariantId[] = [];
      try {
        for (const g of groupByValue(edit.after)) {
          if (!live()) return false;
          await writeMark(kind, g.ids, g.value);
          written.push(...g.ids);
        }
      } catch (e) {
        const partial = partOf(edit, written);
        if (partial && live()) markHistory.push(partial);
        throw e;
      }
    }
    if (!live()) return false;
    if (edit) markHistory.push(edit);
  } catch (e) {
    reportError(e, `${MARK_LABEL[kind]}を変えられません`);
    return false;
  }
  await afterMark(opts.advance ?? false, from);
  return true;
}

/**
 * 履歴の変更を書き戻す（取り消しなら前の値、やり直しなら後の値）。すべて書けたら `settle`。値ごとの書き込みは
 * 別々のコマンドなので、途中で失敗したら、書けた写真を `settlePart` に渡す（履歴を、書けた分と残りに分ける）。
 */
async function replayMark(
  edit: MarkEdit,
  values: Map<VariantId, MarkValue>,
  done: string,
  settle: () => void,
  settlePart: (written: VariantId[]) => void,
): Promise<void> {
  const live = sameCatalog();
  const written: VariantId[] = [];
  try {
    for (const g of groupByValue(values)) {
      if (!live()) return;
      await writeMark(edit.kind, g.ids, g.value);
      written.push(...g.ids);
    }
    if (!live()) return;
    settle();
    notify("info", `${MARK_LABEL[edit.kind]}の変更を${done}（${values.size.toLocaleString()} 枚）`);
  } catch (e) {
    if (live() && written.length > 0) settlePart(written);
    reportError(e, `${MARK_LABEL[edit.kind]}を変えられません`);
  }
}

/**
 * カラーラベルのキーで付けるラベル: 対象がすべて `label` なら null（外す）、そうでなければ `label`。今の
 * ラベルが分からないもの（undefined。読み込んでいない）があれば付ける。
 */
export function nextColorLabel(
  label: ColorLabel,
  current: readonly (ColorLabel | null | undefined)[],
): ColorLabel | null {
  return current.length > 0 && current.every((c) => c === label) ? null : label;
}

/**
 * `ids` の今のカラーラベル（読み込み済みの検索結果から。読み込んでいないものは undefined）。読み込み済みの
 * 項目を 1 回だけ順に見る（写真ごとに探すと、選択の数 × 読み込み済みの件数になる）。
 */
/**
 * この画面で最後に書いたカラーラベル（写真ごと）。検索結果の読み直しは少し後なので、続けて同じキーを押したとき、
 * 読み込み済みの古い値ではなく、書いた値で外すか付けるかを決める。カタログの開閉で空にする（ラベルを変えるのは
 * この画面の操作だけ）。
 */
const writtenColorLabels = new Map<VariantId, ColorLabel | null>();

function loadedColorLabels(ids: readonly VariantId[]): (ColorLabel | null | undefined)[] {
  const wanted = new Set(ids.filter((id) => !writtenColorLabels.has(id)));
  const found = new Map<VariantId, ColorLabel | null>();
  for (const id of ids) {
    if (writtenColorLabels.has(id)) found.set(id, writtenColorLabels.get(id) ?? null);
  }
  if (wanted.size > 0) {
    let left = wanted.size;
    for (const v of searchCache.loaded()) {
      if (wanted.has(v.variant_id) && !found.has(v.variant_id)) {
        found.set(v.variant_id, v.color_label);
        if (--left === 0) break;
      }
    }
  }
  return ids.map((id) => found.get(id));
}


// ---------------------------------------------------------------------------
// イベント
// ---------------------------------------------------------------------------

/** 検索結果のキャッシュの読み直しをまとめる時間（**仮置き**: 100 ms）。 */
const INVALIDATE_DELAY_MS = 100;
let invalidateTimer: ReturnType<typeof setTimeout> | null = null;
/** まとめている変更（変わった variant・影響が広いか・最後の変更を受け取ったときの要求の通し番号）。 */
let pendingChange: { ids: Set<VariantId>; all: boolean; since: number } | null = null;

function scheduleInvalidate(e: Extract<CoreEvent, { type: "catalog_changed" }>): void {
  const change = pendingChange ?? { ids: new Set<VariantId>(), all: false, since: 0 };
  for (const id of e.variant_ids) change.ids.add(id);
  change.all ||= e.all;
  change.since = searchCache.requestMark();
  pendingChange = change;
  if (invalidateTimer !== null) return;
  invalidateTimer = setTimeout(() => {
    invalidateTimer = null;
    const c: CatalogChangeSet | null = pendingChange;
    pendingChange = null;
    // 新しい世代を待たせている（取り込み中）なら読み直さない: その世代にするときに表示中の範囲のページを
    // 読み直し、ほかのページは古い世代として、次に見たときに読み直す。
    if (c && !pendingSearch) searchCache.invalidate(c);
  }, INVALIDATE_DELAY_MS);
}

/** 取り込み中のカタログの変更で、フォルダ・件数・候補・詳細を読み直す合図（IMPORT_REFRESH_MS に 1 回）。 */
const importVersionsThrottle = new Throttle(IMPORT_REFRESH_MS, () =>
  appStore.set((s) => ({ detailsVersion: s.detailsVersion + 1, foldersVersion: s.foldersVersion + 1 })),
);

/** フォルダの一覧を読み直す変更。 */
const FOLDER_CHANGES = new Set<string>(["imported", "removed", "files", "folders", "file_status"]);
/** 写真の位置が変わりうる変更（付けた位置・取り込みと、内容の確認・再リンクでのファイルの読み直し。地図の表示 LIB-18）。 */
const LOCATION_CHANGES = new Set<string>(["location", "imported", "file_status"]);

/**
 * 画面が待っていないジョブ（コアが自動で始めたもの）の結果。見つからない写真の確認（FILE-04）は、変わりが
 * あったときだけ知らせる。
 */
function unattendedJobFinished(info: JobInfo): void {
  if (info.kind !== "check_missing") return;
  const notice = describeCheckJob(info, false);
  if (notice) notifyResult(notice);
}

function handleEvent(e: CoreEvent): void {
  switch (e.type) {
    case "search_updated":
      searchUpdated(e.generation, e.count, e.hidden ?? 0);
      break;
    case "catalog_changed":
      // 評価・キャプション・現像設定など、同じ世代のまま内容が変わるもの。続けて来る変更（履歴の移動・
      // 一括適用など）は、短い間まとめて 1 回だけ読み直す。
      scheduleInvalidate(e);
      if (e.change === "imported" && importRunning()) {
        // 取り込みの途中（64 件ごと）の変更は、フォルダ・件数・候補の読み直しを間引く。
        importVersionsThrottle.request();
        break;
      }
      appStore.set((s) => ({
        detailsVersion: s.detailsVersion + 1,
        // フォルダの一覧（見つからない写真の数・つながっていないドライブの印を含む）は、取り込み・削除と、
        // ファイルの場所・状態・フォルダの変更（FILE-02〜04）で読み直す。
        foldersVersion: FOLDER_CHANGES.has(e.change) ? s.foldersVersion + 1 : s.foldersVersion,
        // キーワード・コレクションの一覧（件数を含む）は、それらの変更と、写真の削除・評価などの変更
        // （スマートコレクションの件数）で読み直す。
        organizeVersion:
          e.change === "keywords" || e.change === "collections" || e.change === "removed" || e.change === "marks"
            ? s.organizeVersion + 1
            : s.organizeVersion,
        captureTimeVersion: e.change === "capture_time" ? s.captureTimeVersion + 1 : s.captureTimeVersion,
        locationVersion: LOCATION_CHANGES.has(e.change) ? s.locationVersion + 1 : s.locationVersion,
      }));
      break;
    case "thumbnail_updated":
      // 受け取るたびに状態を作り直さない（知らせは 1 フレームにまとめる。search.ts の ThumbRevs）。
      thumbRevs.set(e.variant_id, e.rev);
      break;
    case "job_progress":
      appStore.set((s) => {
        const cur = s.jobs[e.job_id] ?? {
          jobId: e.job_id,
          kind: e.kind,
          state: "running" as const,
          done: 0,
          total: 0,
          message: null,
          label: JOB_LABEL[e.kind],
        };
        const next = { ...cur, stage: e.stage ?? null, item: e.item ?? null, done: e.done, total: e.total };
        return { jobs: { ...s.jobs, [e.job_id]: next } };
      });
      break;
    case "background_progress":
      // 残りがなくなったら消す（done === total）。
      appStore.set({ background: e.done >= e.total ? null : { done: e.done, total: e.total } });
      break;
    case "job_finished": {
      appStore.set((s) => {
        const cur = s.jobs[e.job_id];
        if (!cur) return {};
        return { jobs: { ...s.jobs, [e.job_id]: { ...cur, state: e.state, message: e.message } } };
      });
      if (e.kind === "import") {
        // 取り込みが終わった: 間引いて待たせている読み直しを、すぐする。キーワード・コレクションの一覧（取り込み時に
        // 付けたキーワード・スマートコレクションの件数。IMP-05）も読み直す（取り込みの途中では読み直さない）。
        searchThrottle.flush();
        importVersionsThrottle.flush();
        appStore.set((s) => ({ organizeVersion: s.organizeVersion + 1 }));
      }
      if (e.state === "failed") notify("error", `${JOB_LABEL[e.kind]}に失敗しました`, e.message ?? undefined);
      // 結果の問い合わせの間にカタログを切り替えたら、結果を捨てる（ジョブの番号はカタログごとに 1 から数え直す
      // ので、新しいカタログの同じ番号のジョブを終わったことにしないように）。
      const session = catalogSession;
      void core
        .job(e.job_id)
        .then((info) => {
          if (session !== catalogSession) return;
          finishJob(info);
          // 画面が待ったジョブ（actions.waitJob）は、待っている側が結果を知らせる。
          if (!attendedJobs.has(info.job_id)) unattendedJobFinished(info);
        })
        .catch((err) => {
          if (session !== catalogSession) return;
          // 結果を読めなくても、イベントの状態で終わらせる（待っている処理（取り込みの完了待ちなど）を
          // 止めたままにせず、一覧からも消す）。結果は null、読めなかった理由は error に入れる。
          const cur = appStore.get().jobs[e.job_id];
          finishJob({
            job_id: e.job_id,
            kind: e.kind,
            state: e.state,
            done: cur?.done ?? 0,
            total: cur?.total ?? 0,
            result: null,
            error: toApiError(err).info,
          });
        });
      break;
    }
    case "warning":
      // 現像の描画の警告は現像の画面に出すので、通知にはしない。
      if (e.code !== "render") notify("warning", e.message);
      break;
    case "preview_updated":
      break;
  }
}

let eventsInstalled = false;

function installEventHandlers(): void {
  if (eventsInstalled) return;
  eventsInstalled = true;
  onCoreEvent(handleEvent);
}

// ---------------------------------------------------------------------------
// カタログ
// ---------------------------------------------------------------------------

/**
 * カタログを開く・閉じるたびに増える番号。複数のフォルダの取り込みのような続きのある処理が、始めたときと
 * 同じカタログかを確かめる（閉じた・切り替えた・復元した後に、残りを別のカタログへ送らないため）。
 */
let catalogSession = 0;

const catalogChangeListeners = new Set<() => void>();

/**
 * カタログを開いた・閉じたときに呼ぶ関数を登録する（catalogSession が増えるたび）。variant の ID はカタログの
 * 中だけの番号なので、前のカタログの写真を指す状態（自動同期の送り待ち・参照の写真など）を捨てるのに使う。
 */
export function onCatalogChanged(listener: () => void): () => void {
  catalogChangeListeners.add(listener);
  return () => catalogChangeListeners.delete(listener);
}

/** catalogSession を進めて、登録された関数を呼ぶ。 */
function nextCatalogSession(): void {
  catalogSession++;
  for (const l of catalogChangeListeners) l();
}

/** 前のカタログの、待たせている読み直しとサムネイルの rev を捨てる（カタログを開いた・閉じたとき）。 */
function forgetCatalogState(): void {
  attendedJobs.clear();
  pendingSearch = null;
  searchThrottle.cancel();
  importVersionsThrottle.cancel();
  pendingChange = null;
  if (invalidateTimer !== null) clearTimeout(invalidateTimer);
  invalidateTimer = null;
  thumbRevs.clear();
  forgetMarkHistory();
}

/** カタログを開いた後の状態にする。 */
async function catalogOpened(status: CatalogStatus): Promise<void> {
  nextCatalogSession();
  // 新しく開いたコアの検索の世代は 1 から数え直すので、前のカタログの世代を残さない（残すと、新しい
  // カタログの search_updated を古いものとして捨てる）。
  forgetCatalogState();
  searchCache.reset(0, 0);
  appStore.set({
    catalog: status,
    catalogError: null,
    catalogOpening: null,
    search: null,
    selection: { ids: [], current: null, currentIndex: null, anchorIndex: null, anchorId: null },
    filter: {},
    sort: DEFAULT_SORT,
    mode: "grid",
    dialog: null,
    clipboard: null,
  });
  modeSeq++;
  writtenColorLabels.clear();
  appStore.set((s) => ({
    foldersVersion: s.foldersVersion + 1,
    organizeVersion: s.organizeVersion + 1,
    targetCollection: loadTargetCollection(status.catalog_path),
  }));
  for (const w of status.warnings) handleEvent(w);
  await runSearch();
}

/**
 * カタログを閉じた後の状態にする（カタログの選択の画面に戻る）。
 *
 * コアは閉じるときに実行中のジョブを取り消すが、閉じた後はイベントを送らず、ジョブの状態も問い合わせられない。
 * そのため、待っているもの（actions.waitJob）には取り消しとして返す。
 */
function catalogClosed(): void {
  // 待ちを返す前に増やす（返された待ちの続きが、閉じたことを分かるように）。
  nextCatalogSession();
  forgetCatalogState();
  searchCache.reset(0, 0);
  const jobs = appStore.get().jobs;
  appStore.set({
    catalog: null,
    catalogOpening: null,
    search: null,
    searching: false,
    selection: { ids: [], current: null, currentIndex: null, anchorIndex: null, anchorId: null },
    mode: "grid",
    dialog: null,
    clipboard: null,
    jobs: {},
    background: null,
    targetCollection: null,
  });
  modeSeq++;
  writtenColorLabels.clear();
  for (const [id, waiters] of [...jobWaiters]) {
    jobWaiters.delete(id);
    const job = jobs[id];
    const info: JobInfo = {
      job_id: id,
      kind: job?.kind ?? "import",
      state: "cancelled",
      done: job?.done ?? 0,
      total: job?.total ?? 0,
      result: null,
      error: null,
    };
    for (const w of waiters) w(info);
  }
}

/** カタログを開く（失敗は catalogError に入れる）。 */
async function openCatalog(path: string, create: boolean): Promise<boolean> {
  appStore.set({ catalogOpening: path });
  try {
    const status = await app.openCatalog(path, create);
    await catalogOpened(status);
    return true;
  } catch (e) {
    const error = toApiError(e).info;
    // アプリは別のカタログを開く前に今のカタログを閉じる。開けなかったときは、今のカタログが閉じたか
    // （検証の段階での失敗なら開いたまま）をアプリに確かめて、画面の状態を合わせる。
    if (appStore.get().catalog) {
      const still = await app
        .appStatus()
        .then((st) => st.catalog)
        .catch(() => null);
      if (still) {
        appStore.set({ catalogOpening: null });
        reportError(e, "カタログを開けません");
        return false;
      }
      catalogClosed();
    }
    appStore.set({ catalogOpening: null, catalogError: { path, error } });
    return false;
  }
}

// ---------------------------------------------------------------------------
// 取り込み
// ---------------------------------------------------------------------------

/**
 * フォルダを取り込み、終わったら結果を知らせて検索し直す（失敗は通知して null）。
 *
 * 待っている間にカタログを閉じた（切り替え・復元を含む）ときは、閉じたカタログの結果なので、知らせも検索の
 * し直しもせずに返す（catalogClosed が待ちを取り消しとして返す）。
 */
async function importFolder(path: string, recursive: boolean, options?: ImportOptions): Promise<JobInfo | null> {
  const session = catalogSession;
  try {
    const jobId = await core.importFolder(path, recursive, options);
    if (session !== catalogSession) return null;
    const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    trackJob(jobId, "import", `取り込み: ${name}`);
    const info = await waitJob(jobId);
    if (session !== catalogSession) return info;
    const r = info.result;
    if (r && r.type === "import") {
      // 詳細（コピーしたファイルの一覧など）は結果の記録にも残し、上の帯の「結果」から見られるようにする。
      notifyResult(describeImportReport(r));
    } else if (info.state === "succeeded" && info.error) {
      // 終わったが結果を読めなかった（失敗は job_finished のイベントで知らせるので、ここでは知らせない）。
      notify("warning", "取り込みは終わりましたが、結果を読めません", info.error.message);
    }
    appStore.set((s) => ({ foldersVersion: s.foldersVersion + 1 }));
    await runSearch();
    return info;
  } catch (e) {
    if (session !== catalogSession) return null;
    reportError(e, "取り込めません");
    return null;
  }
}

/** コピー取り込みの結果の次の連番を、次のフォルダの取り込みの開始番号にする（名前を変えないときはそのまま）。 */
export function continueSequence(options: ImportOptions | undefined, info: JobInfo | null): ImportOptions | undefined {
  const rename = options?.copy?.rename;
  const r = info?.result;
  if (!options?.copy || !rename || !r || r.type !== "import" || !r.copy) return options;
  return { ...options, copy: { ...options.copy, rename: { ...rename, sequence_start: r.copy.next_sequence } } };
}

/**
 * フォルダを順に取り込む（1 つずつ。結果は importFolder が知らせる）。
 *
 * 各フォルダの前と、取り込みが終わった後に、始めたときと同じカタログが開いているかを確かめ、違えば残りを
 * やめる（閉じた・切り替えた・復元した後に、残りを別のカタログへ送らないため）。取り込みが取り消された
 * ときも残りをやめる（利用者の取り消しのほか、カタログを閉じるときにコアが取り消して、閉じ終わる前に
 * 知らせてくることがあるため）。
 */
async function importFolders(
  folders: readonly string[],
  recursive: boolean,
  options?: ImportOptions,
  /**
   * フォルダごとに足す指定（`folders` と同じ順。取り込みの選別画面で選んだファイル。IMP-10）。連番の続き
   * （continueSequence）は、これを足す前の共通の指定で引き継ぐ。
   */
  extras?: readonly (Pick<ImportOptions, "only" | "only_scan"> | undefined)[],
): Promise<void> {
  const session = catalogSession;
  const stop = (reason: string, rest: number) => {
    if (rest > 0) notify("info", `${reason}ため、残りの ${rest.toLocaleString()} 個のフォルダは取り込みませんでした`);
  };
  let current = options;
  for (let i = 0; i < folders.length; i++) {
    if (session !== catalogSession || appStore.get().catalog === null) {
      stop("カタログを閉じた", folders.length - i);
      return;
    }
    const extra = extras?.[i];
    const info = await importFolder(
      folders[i],
      recursive,
      extra && Object.keys(extra).length > 0 ? { ...current, ...extra } : current,
    );
    // コピー取り込みの連番は、次のフォルダで続きから付ける（IMP-03。フォルダごとに 1 から始め直さない）。
    current = continueSequence(current, info);
    const rest = folders.length - i - 1;
    if (session !== catalogSession) {
      stop("カタログを閉じた", rest);
      return;
    }
    if (info?.state === "cancelled") {
      stop("取り込みが取り消された", rest);
      return;
    }
  }
}

export const actions = {
  // 通知
  notify,
  dismissToast,
  reportError,
  describeError,
  // ジョブ
  trackJob,
  waitJob,
  // カタログ
  installEventHandlers,
  openCatalog,
  catalogOpened,
  catalogClosed,
  clearCatalogError: () => appStore.set({ catalogError: null }),
  /** 開いているカタログの設定を、保存した値にする（書き出しの既定の色空間などを使う画面のため）。 */
  setCoreSettings: (settings: CoreSettings) =>
    appStore.set((s) => (s.catalog ? { catalog: { ...s.catalog, core_settings: settings } } : {})),
  setStatus: (status: AppStatus) => appStore.set({ status }),
  // 表示
  setMode(mode: Mode) {
    const seq = ++modeSeq;
    const s = appStore.get();
    if (mode !== "grid" && s.selection.current === null && searchCache.count > 0) {
      // 写真を選んでいる途中（クリックの直後など）なら、その結果を待つ。まだ何も選ばれていなければ先頭の写真を
      // 選んでから切り替える（先に先頭を選び直すと、選んでいる途中の写真を打ち消してしまう）。選べなかった・
      // その間に別の切り替えがあったときは切り替えない。
      void (async () => {
        await pendingSelect;
        if (seq !== modeSeq) return;
        if (appStore.get().selection.current === null) {
          const ok = await selectIndex(0);
          if (!ok || seq !== modeSeq) return;
        }
        appStore.set({ mode });
      })();
      return;
    }
    appStore.set({ mode });
  },
  openDialog: (dialog: DialogState) => appStore.set({ dialog }),
  closeDialog: () => appStore.set({ dialog: null }),
  setAutoAdvance(v: boolean) {
    try {
      localStorage.setItem(AUTO_ADVANCE_KEY, v ? "1" : "0");
    } catch {
      // 保存できなくても、このセッションでは有効にする。
    }
    appStore.set({ autoAdvance: v });
  },
  // 検索
  runSearch,
  setFilter(patch: Partial<SearchFilter>) {
    appStore.set((s) => ({ filter: { ...s.filter, ...patch } }));
    void runSearch();
  },
  replaceFilter(filter: SearchFilter) {
    appStore.set({ filter });
    void runSearch();
  },
  /**
   * どこを見るか（フォルダ・コレクション・すべての写真）を切り替える。フォルダとコレクションはどちらか
   * 1 つ（Lightroom の「ソース」と同じ）で、ほかの絞り込みの条件は残す。
   */
  showFolder(folderId: number, includeSubfolders: boolean) {
    actions.setFilter({
      folder_id: folderId,
      include_subfolders: includeSubfolders,
      collection_id: null,
      last_import: false,
    });
  },
  showCollection(collectionId: CollectionId) {
    actions.setFilter({ collection_id: collectionId, folder_id: null, last_import: false });
  },
  showAll() {
    actions.setFilter({ folder_id: null, collection_id: null, last_import: false });
  },
  /** 最新の取り込みで登録した写真・動画だけを見る（フォルダ・コレクションの選択は外す。ほかの条件は残す）。 */
  showLastImport() {
    actions.setFilter({ folder_id: null, collection_id: null, last_import: true });
  },
  setSort(sort: SearchSort) {
    appStore.set({ sort });
    void runSearch();
  },
  // 選択
  selectIndex,
  selectById,
  selectIds,
  locate,
  moveSelection,
  /** 位置の写真を選んでルーペで開く（グリッドのダブルクリック）。選べなかったら開かない（戻り値は開いたか）。 */
  async openInLoupe(index: number, expect?: VariantId): Promise<boolean> {
    const seq = ++modeSeq;
    const ok = await selectIndex(index, { expect });
    if (ok && seq === modeSeq) appStore.set({ mode: "loupe" });
    return ok && seq === modeSeq;
  },
  kindOf,
  knownVideoCount,
  /** 選択中の写真の概要（選んだときの項目。順は決まっていない）。 */
  selectedSummaries: (): Iterable<SelectedSummary> => selectedSummaries.values(),
  async selectAll() {
    const seq = ++selectSeq;
    const n = Math.min(searchCache.count, 10_000);
    // 今の世代の項目だけを使う（キャッシュのページの数には上限があるので、読んだ値をそのまま使う）。
    const items = await searchCache.items(0, n);
    if (seq !== selectSeq) return;
    rememberSelected(items);
    const ids = items.map((v) => v.variant_id);
    appStore.set((s) => ({ selection: { ...s.selection, ids } }));
    if (searchCache.count > n) notify("info", `先頭の ${n.toLocaleString()} 件を選びました`);
  },
  selectNone: () => {
    selectSeq++;
    appStore.set((s) => ({
      selection: { ...s.selection, ids: s.selection.current !== null ? [s.selection.current] : [] },
    }));
  },
  /**
   * 選択の反転・同じ評価の写真を選ぶ・同じ撮影日の写真を選ぶ（state/selectLogic.ts。対象は selectAll と同じく、
   * 検索結果の先頭の 10,000 件まで）。表示中の写真が選んだ中になければ、選んだ先頭の写真を表示中にする。
   */
  async selectBy(rule: SelectRule) {
    const seq = ++selectSeq;
    const n = Math.min(searchCache.count, 10_000);
    const items = await searchCache.items(0, n);
    if (seq !== selectSeq) return;
    const sel = appStore.get().selection;
    const now = new Set(sel.ids);
    if (sel.current !== null) now.add(sel.current);
    const picked = pickIndexes(items, rule, now);
    if (picked.length === 0) {
      notify("info", nothingToSelectText(rule));
      return;
    }
    const chosen = picked.map((i) => items[i]);
    rememberSelected(chosen);
    const ids = chosen.map((v) => v.variant_id);
    const keep = sel.current !== null && ids.includes(sel.current);
    appStore.set((s) => ({
      selection: keep
        ? { ...s.selection, ids }
        : { ids, current: ids[0], currentIndex: picked[0], anchorIndex: picked[0], anchorId: ids[0] },
    }));
    notify("info", selectedText(rule, ids.length, searchCache.count > n));
  },
  targets,
  pasteTargets,
  // 選別（LIB-04・05）
  setRating(rating: Rating, opts?: MarkOptions) {
    return enqueueMark(() => mark("rating", targets(), rating, opts));
  },
  /** 写真を指定して評価を付ける（選別表示の枠の ★ のクリック。次の写真へは進まない）。 */
  setRatingOf(ids: VariantId[], rating: Rating) {
    return enqueueMark(async () => {
      if (ids.length === 0) return;
      const live = sameCatalog();
      try {
        const edit = editOf("rating", await core.variantMarks(ids), () => rating);
        if (!live()) return;
        await writeMark("rating", ids, rating);
        if (edit && live()) markHistory.push(edit);
      } catch (e) {
        reportError(e, "評価を変えられません");
      }
    });
  },
  /** 評価を 1 つ上げる・下げる（]・[。写真ごとに今の評価から動かす。★0〜5 の外には動かない）。 */
  stepRating(delta: 1 | -1) {
    return enqueueMark(() => mark("rating", targets(), (m) => steppedRating(m.rating, delta)));
  },
  setFlag(flag: Flag, opts?: MarkOptions) {
    return enqueueMark(() => mark("flag", targets(), flag, opts));
  },
  setColorLabel(label: ColorLabel | null, opts?: MarkOptions) {
    return enqueueMark(() => mark("color_label", targets(), label, opts));
  },
  /** 直前の選別の印の変更（評価・フラグ・カラーラベル）を取り消す（Ctrl / ⌘ + Z。現像の画面の外）。 */
  undoMark() {
    return enqueueMark(async () => {
      const edit = markHistory.peekUndo();
      if (!edit) {
        notify("info", "取り消せる評価・フラグ・カラーラベルの変更がありません");
        return;
      }
      await replayMark(
        edit,
        edit.before,
        "取り消しました",
        () => markHistory.settleUndo(edit),
        (written) => markHistory.settleUndoPart(edit, written),
      );
    });
  },
  /** 取り消した選別の印の変更をやり直す（Ctrl / ⌘ + Shift + Z・Ctrl / ⌘ + Y）。 */
  redoMark() {
    return enqueueMark(async () => {
      const edit = markHistory.peekRedo();
      if (!edit) {
        notify("info", "やり直せる評価・フラグ・カラーラベルの変更がありません");
        return;
      }
      await replayMark(
        edit,
        edit.after,
        "やり直しました",
        () => markHistory.settleRedo(edit),
        (written) => markHistory.settleRedoPart(edit, written),
      );
    });
  },
  /**
   * カラーラベルのキー（6〜9）: 対象の写真がすべてそのラベルなら外し（なしにする）、そうでなければ付ける
   * （Lightroom と同じ。混在するときは付ける）。今のラベルは読み込み済みの検索結果で調べる（読み込んで
   * いない写真があれば、付ける）。
   */
  toggleColorLabel(label: ColorLabel, opts?: MarkOptions) {
    return enqueueMark(() => {
      const ids = targets();
      return mark("color_label", ids, nextColorLabel(label, loadedColorLabels(ids)), opts);
    });
  },
  // 取り込み
  importFolder,
  importFolders,
  setClipboard: (clipboard: AppState["clipboard"]) => appStore.set({ clipboard }),
  copySettingsOf,
};
