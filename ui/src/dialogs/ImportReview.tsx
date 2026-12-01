// 取り込みの選別画面（IMP-10。docs/import_review_design.md）: 取り込むフォルダを選んだら、ウィンドウ全体の画面で、
// 取り込むファイルをじっくり選べる。取り込み（IMP-01〜IMP-07・VID-01）の設定もここで決める。
//
// - 左: 取り込み元のフォルダの木（フォルダごとの「選んだ数 / 全体」。チェックでフォルダごと選ぶ・外す。クリックで
//   そのフォルダだけ表示）、撮影日ごとの数、状態の絞り込み。
// - 中央: サムネイルの一覧（撮影日の見出し。仮想スクロール）か、1 枚表示（長辺 2560 のプレビュー。クリックで等倍）。
// - 右: 注目している 1 枚の情報（撮影情報・コピー先での場所と名前の見込み）、コピー先のフォルダの木と
//   フォルダごとにコピーされる数（コピーしないときは登録するフォルダ）、取り込みの設定（ImportSettings.tsx）。
// - 下の帯: 取り込む数と大きさ、キャンセル・取り込む。
//
// 一覧・サムネイル・撮影情報・コピー先の見込みは、どれもコアが何も登録せず・何も書かずに返す（genzo-api の
// import_scan.rs）。一覧はまとまりごとに読み、撮影情報は裏で読む（画面に見えているあたりを先に）。読み終わる前でも
// 選別と取り込みはできる。取り込み済みの見込み（クイックハッシュと大きさが同じ登録済みのファイルがある）のものは、
// 初めから外さない（見込みが外れたときに、新しい写真を取りこぼさないため。取り込みのときに全体を照合する）。
//
// 選別の内容は保存しない（閉じたら捨てる）。設定は、取り込みを始めたときに保存する（重複・RAW と JPEG はカタログの
// 設定、それ以外はアプリの設定。次に開いたときの初めの値）。
//
// ドロップで渡されたもの（Dialogs.tsx）は、アプリの path_kinds で種類を確かめ、フォルダではなかったもの・
// 見つからなかったものは走査せずに注意を出す（名前からは推定しない。"2024.Kyoto" のようなフォルダもあるため）。
// 「参照…」「追加…」で OS のフォルダの選択から選んだものはフォルダなので、確かめない。

import { useVirtualizer } from "@tanstack/react-virtual";
import { type MouseEvent, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import * as appApi from "../api/app";
import * as core from "../api/core";
import { toApiError } from "../api/errors";
import type {
  CopySettings,
  ErrorInfo,
  ImportDestinationName,
  ImportSourceDetail,
  ImportSourceFile,
  ImportSourceGroups,
  ImportSourceScan,
  NamePreview,
} from "../api/types";
import { importPreviewUrl, importScrubUrl, importThumbUrl, importTinyUrl } from "../api/uri";
import { Icon } from "../components/Icon";
import { formatBytes, formatDuration } from "../format";
import { isTyping } from "../keyboard";
import { actions, appStore, useApp } from "../state/app";
import { reloadPresets, usePresets } from "../state/presets";
import { DEFAULT_CULLING_OPTIONS } from "./cullingLogic";
import { baseName } from "./dialogFormat";
import { onImportFolders, takeImportFolders } from "./importDrop";
import {
  type ImportChoice,
  type ImportForm,
  type PathKind,
  copySettingsOf,
  importChoiceFrom,
  importChoiceRequest,
  importFormFrom,
  importOptionsOf,
  importPreferencesOf,
  importPresetChoice,
  nonFolderPaths,
  validateImportForm,
} from "./importLogic";
import "./importReview.css";
import {
  DETAIL_CHUNK,
  LIST_PAGE,
  NO_BURSTS,
  NO_FILTER,
  type BurstMark,
  type ReviewData,
  type ReviewFilter,
  type ReviewItem,
  type ReviewSort,
  type StatusFilter,
  type TreeNode,
  burstExtras,
  burstIndex,
  checkState,
  dayCounts,
  dayLabel,
  describeImported,
  describeReview,
  destinationFolderOf,
  destinationBreakdown,
  dirOf,
  exposureText,
  featureChunkStep,
  flattenTree,
  folderRequests,
  importsAlone,
  isFiltered,
  itemSelected,
  itemState,
  mergePairSelection,
  nextDetailChunk,
  pairPartnersOutside,
  percent,
  reviewCounts,
  reviewItems,
  reviewNotes,
  reviewRows,
  selectEverything,
  sequenceRank,
  setFiles,
  setItems,
  shouldRefreshGroups,
  softFiles,
  sourceTree,
  statusCounts,
  visibleItems,
  whenText,
  withBursts,
  countsAsImport,
} from "./importReviewLogic";
import { SCRUB_HOVER_DELAY_MS, scrubIndex } from "../viewer/videoFrameLogic";
import { ImportSettings } from "./ImportSettings";
import { VideoToolsNotice } from "./VideoToolsNotice";
import { chooseFolder } from "./native";
import { ErrorBox } from "./parts";
import { loadStored, saveStored } from "./storage";

const LAST_FOLDER_KEY = "import.lastFolder";
const TILE_KEY = "import.tileSize";
const FOLD_KEY = "import.foldBursts";
/** 連写のまとまりのために、画像の特徴を 1 回に読ませる数（仮置き。1 件ごとにサムネイルを作るので、小さめにする）。 */
const FEATURE_CHUNK = 32;
/** 画像の特徴を続けて読めなかったときに、あきらめる回数。 */
const FEATURE_MAX_ERRORS = 3;
/** 画像の特徴の読み残しを、読み直すまでの待ち（ワーカーの起動し直しを待つ）。 */
const FEATURE_RETRY_WAIT_MS = 500;

/** 名前の例・見込みを作り直すまでの待ち（入力の途中で毎回コアに問い合わせない）。 */
const PREVIEW_DELAY_MS = 150;
/** 一覧の続きが届くのを待つ間隔（撮影情報を、手元の分だけ先に読み終えたとき）。 */
const DETAIL_WAIT_MS = 200;
/** サムネイルの大きさ（長辺の画素。仮置き）。 */
const TILE_MIN = 96;
const TILE_MAX = 260;
const TILE_DEFAULT = 150;
/** サムネイルの間隔と、名前の行の高さ。 */
const TILE_GAP = 8;
const TILE_LABEL = 20;
/** 日付の見出しの行の高さ。 */
const DAY_ROW = 34;
/** 1 枚表示の下の帯に並べる、前後の数。 */
const STRIP_SIDE = 10;

/**
 * 一覧のパスの種類を、アプリの path_kinds で確かめる（`trusted` は OS のフォルダの選択から選んだものなので
 * 確かめない）。確かめられなかったものは種類が分からないままにする（走査して、だめならコアが知らせる）。
 */
function usePathKinds(folders: string[], trusted: ReadonlySet<string>): ReadonlyMap<string, PathKind> {
  const [kinds, setKinds] = useState<ReadonlyMap<string, PathKind>>(() => new Map());
  useEffect(() => {
    const unchecked = folders.filter((f) => !trusted.has(f) && !kinds.has(f));
    if (unchecked.length === 0) return;
    let alive = true;
    appApi
      .pathKinds(unchecked)
      .then((list) => {
        if (!alive) return;
        setKinds((prev) => {
          const next = new Map(prev);
          unchecked.forEach((p, i) => {
            const k = list[i];
            if (k) next.set(p, k);
          });
          return next;
        });
      })
      .catch((e) => console.warn("パスの種類を確かめられません", e));
    return () => {
      alive = false;
    };
  }, [folders, trusted, kinds]);
  return kinds;
}

/** コピーの設定の名前の例（コアに問い合わせる。コピーしないときは null）。 */
function useNamePreview(form: ImportForm): NamePreview | null {
  const copy = copySettingsOf(form);
  const key = copy ? JSON.stringify({ ...copy, destination: "" }) : null;
  const [preview, setPreview] = useState<NamePreview | null>(null);
  useEffect(() => {
    if (key === null) {
      setPreview(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      core
        .importNamePreview(JSON.parse(key))
        .then((p) => alive && setPreview(p))
        .catch((e) => alive && setPreview({ examples: [], error: String(e?.message ?? e) }));
    }, PREVIEW_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [key]);
  return preview;
}

/** 読んだ一覧（走査の結果と、番号で引く詳細・コピー先の見込み）。 */
interface Loaded {
  scan: ImportSourceScan;
  /** 頼んだフォルダの数（まとめたことの注意に使う）。 */
  requested: number;
  files: ImportSourceFile[];
  details: (ImportSourceDetail | undefined)[];
  folders: (string | undefined)[];
  foldersAlone: (string | undefined)[];
  foldersEstimated: (boolean | undefined)[];
}

const n = (v: number) => v.toLocaleString("ja-JP");

// ---------------------------------------------------------------------------
// 部品
// ---------------------------------------------------------------------------

/** 3 つの状態のチェック（すべて・一部・なし）。 */
function TriCheck(props: { state: "all" | "some" | "none"; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = props.state === "some";
  }, [props.state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="imp-tree-check"
      checked={props.state === "all"}
      disabled={props.disabled}
      aria-label={props.label}
      title={props.state === "all" ? "このフォルダをすべて外す" : "このフォルダをすべて選ぶ"}
      onClick={(e) => e.stopPropagation()}
      onChange={() => props.onChange(props.state !== "all")}
    />
  );
}

/**
 * フォルダの木（取り込み元・コピー先で共通）。階層の字下げと線、開く・閉じるの三角、フォルダの絵、右端に数、
 * 数の下に細い帯（割合）。行をクリックすると、そのフォルダだけを一覧に表示する（もう一度クリックで戻す）。
 */
function FolderTree(props: {
  label: string;
  tops: readonly TreeNode[];
  closed: ReadonlySet<string>;
  onToggleOpen: (key: string) => void;
  /** 一覧に表示しているフォルダ（行の鍵）。 */
  active: string | null;
  onActivate: (key: string | null) => void;
  /** 強調する行（注目している 1 枚のフォルダ）。 */
  marked?: string | null;
  /** 数の表示と、帯の割合（0〜100）。 */
  count: (node: TreeNode) => { text: string; bar: number };
  /** チェック（取り込み元の木だけ）。 */
  onCheck?: (node: TreeNode, on: boolean) => void;
  checkDisabled?: boolean;
  /** 根の行を取り込みから除く（取り込み元が複数のときだけ）。 */
  onRemove?: (node: TreeNode) => void;
}) {
  const rows = flattenTree(props.tops, props.closed);
  return (
    <div className="imp-tree" role="tree" aria-label={props.label}>
      {rows.map((node) => {
        const open = !props.closed.has(node.key);
        const count = props.count(node);
        const isNew = node.exists === false;
        const on = props.active === node.key;
        return (
          <div
            key={node.key}
            role="treeitem"
            aria-level={node.depth + 1}
            aria-expanded={node.children.length > 0 ? open : undefined}
            aria-selected={on}
            className={`imp-tree-row${on ? " on" : ""}${props.marked === node.key ? " marked" : ""}`}
            title={node.path}
            onClick={() => props.onActivate(on ? null : node.key)}
          >
            <span className="imp-tree-main">
              {node.depth > 0 && (
                <span className="imp-tree-indent">
                  {Array.from({ length: node.depth }, (_, i) => (
                    <span key={i} className="imp-tree-guide" />
                  ))}
                </span>
              )}
              <button
                type="button"
                className="imp-tree-chev"
                disabled={node.children.length === 0}
                aria-label={open ? "閉じる" : "開く"}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onToggleOpen(node.key);
                }}
              >
                {node.children.length > 0 && <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />}
              </button>
              {props.onCheck && (
                <TriCheck
                  state={checkState(node)}
                  label={`${node.name} を選ぶ`}
                  disabled={props.checkDisabled}
                  onChange={(v) => props.onCheck?.(node, v)}
                />
              )}
              <Icon name={isNew ? "folderPlus" : "folder"} size={14} className={isNew ? "imp-new-icon" : undefined} />
              <span className="imp-tree-name">{node.name}</span>
              {isNew && <span className="imp-new">新規</span>}
              <span className="imp-tree-count">{count.text}</span>
              {props.onRemove && node.depth === 0 && (
                <button
                  type="button"
                  className="imp-tree-chev"
                  aria-label={`${node.name} を取り込みから除く`}
                  title="このフォルダを取り込みから除く"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onRemove?.(node);
                  }}
                >
                  <Icon name="close" size={11} />
                </button>
              )}
            </span>
            <span className="imp-tree-bar" style={{ marginLeft: node.depth * 14 + (node.depth > 0 ? 24 : 19) }}>
              <span style={{ width: `${count.bar}%` }} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * サムネイルの画像。まず小さなサムネイル（カメラが埋め込んだ小さな画像。速い）を出し、出せたら裏で長辺 320 の
 * ものを読んで差し替える（小さなものは粗く、上下に黒い帯が付いていることがあるため）。小さなものを読めなければ、
 * 初めから長辺 320 のものを読む。どちらも WebView が覚えるので、スクロールで戻ったときは作り直さない。
 */
function ThumbImage(props: { scanId: number; index: number }) {
  const [stage, setStage] = useState<"tiny" | "upgrading" | "full">("tiny");
  const full = importThumbUrl(props.scanId, props.index);
  return (
    <>
      <img
        src={stage === "full" ? full : importTinyUrl(props.scanId, props.index)}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onLoad={() => setStage((s) => (s === "tiny" ? "upgrading" : s))}
        onError={() => setStage("full")}
      />
      {stage === "upgrading" && (
        <img className="imp-preload" src={full} alt="" onLoad={() => setStage("full")} onError={() => undefined} />
      )}
    </>
  );
}

/** 取り込み前のスクラブ表示のフレームを読めなかったときに、同じフレームを頼み直す間隔と回数（仮置き）。 */
const SCRUB_RETRY_MS = 400;
const SCRUB_MAX_RETRIES = 8;

/**
 * 動画のスクラブ表示（VID-05。ライブラリのグリッドと同じ動き）: カーソルを載せて少し待つと、カーソルの左右の
 * 位置のフレームを重ねて出す。フレームはコアが利用者の ffmpeg で 1 枚ずつ作る（作っている間のほかの要求は 503）。
 * 読めなかったら、カーソルが止まっていても同じフレームを少し待って頼み直す（ffmpeg がないなど直らない失敗で
 * 頼み続けないよう、回数に上限を付ける）。
 */
function useScrub(enabled: boolean) {
  const [frame, setFrame] = useState<number | null>(null);
  const [retry, setRetry] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hovered = useRef(0);
  const hoveredRatio = useRef(0);
  const [ratio, setRatio] = useState(0);
  /** 今出しているフレーム（読めなかった知らせが、前のフレームのものかを見分ける）。 */
  const shown = useRef<number | null>(null);
  const clearRetry = () => {
    if (retryTimer.current !== null) clearTimeout(retryTimer.current);
    retryTimer.current = null;
  };
  const show = (index: number | null) => {
    if (index === shown.current) return;
    shown.current = index;
    clearRetry();
    setRetry(0);
    setFrame(index);
  };
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      if (retryTimer.current !== null) clearTimeout(retryTimer.current);
    },
    [],
  );
  const onMouseMove = (e: MouseEvent<HTMLElement>) => {
    if (!enabled) return;
    const box = e.currentTarget.getBoundingClientRect();
    const index = scrubIndex(e.clientX - box.left, box.width);
    hovered.current = index;
    // カーソルの位置（0〜1。縦の棒を出す位置）。
    hoveredRatio.current = box.width > 0 ? Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) : 0;
    if (frame !== null) {
      show(index);
      setRatio(hoveredRatio.current);
    } else if (timer.current === null) {
      timer.current = setTimeout(() => {
        timer.current = null;
        show(hovered.current);
        setRatio(hoveredRatio.current);
      }, SCRUB_HOVER_DELAY_MS);
    }
  };
  const onMouseLeave = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    show(null);
  };
  /** `failed` のフレームを読めなかった（ほかのフレームを作っていた・作れない）。 */
  const onFrameError = (failed: number) => {
    if (failed !== shown.current || retryTimer.current !== null || retry >= SCRUB_MAX_RETRIES) return;
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null;
      if (shown.current === failed) setRetry((r) => r + 1);
    }, SCRUB_RETRY_MS);
  };
  return { frame: enabled ? frame : null, ratio, retry, onMouseMove, onMouseLeave, onFrameError };
}

/** サムネイルの 1 つ。 */
const Tile = memo(function Tile(props: {
  scanId: number;
  item: ReviewItem;
  position: number;
  name: string;
  video: boolean;
  paired: boolean;
  /** 連写のまとまりの印（まとまりでなければ undefined）。 */
  burst: BurstMark | undefined;
  /** 連写のまとまりを、開く・畳むことができるか（「連写をまとめる」が入のとき）。 */
  foldable: boolean;
  selected: boolean;
  /** 含むファイルの一部だけを選んでいるか（畳んだ連写）。 */
  partial: boolean;
  focused: boolean;
  imported: boolean;
  unreadable: boolean;
  disabled: boolean;
  onFocus: (position: number) => void;
  onToggle: (position: number, shift: boolean) => void;
  onOpen: (position: number) => void;
  onBurst: (key: number) => void;
}) {
  const { item, position, burst } = props;
  const scrub = useScrub(props.video);
  const cls = `imp-tile${props.selected ? " on" : ""}${props.focused ? " focus" : ""}${props.imported ? " imported" : ""}${burst?.folded ? " folded" : ""}`;
  return (
    <div
      className={cls}
      title={props.name}
      data-pos={position}
      onClick={(e) => {
        if (e.shiftKey) props.onToggle(position, true);
        else props.onFocus(position);
      }}
      onDoubleClick={() => props.onOpen(position)}
    >
      <div className="imp-tile-img" onMouseMove={scrub.onMouseMove} onMouseLeave={scrub.onMouseLeave}>
        <ThumbImage scanId={props.scanId} index={item.primary} />
        {scrub.frame !== null && (
          <img
            className="imp-scrub"
            src={importScrubUrl(props.scanId, item.primary, scrub.frame, scrub.retry)}
            alt=""
            decoding="async"
            draggable={false}
            // ffmpeg がない・ほかのフレームを作っている間は出ない（サムネイルのまま。少し待って頼み直す）。
            onError={(e) => {
              e.currentTarget.style.visibility = "hidden";
              if (scrub.frame !== null) scrub.onFrameError(scrub.frame);
            }}
            onLoad={(e) => {
              e.currentTarget.style.visibility = "visible";
            }}
          />
        )}
        {scrub.frame !== null && (
          // スクラブ表示の位置: カーソルの位置に縦の棒を出す（ライブラリのグリッドと同じ）。
          <span className="imp-scrub-line" style={{ left: `${scrub.ratio * 100}%` }} />
        )}
        <input
          type="checkbox"
          ref={(el) => {
            if (el) el.indeterminate = props.partial;
          }}
          checked={props.selected && !props.partial}
          disabled={props.disabled}
          aria-label={burst?.folded ? `${props.name} を含む連写の ${burst.size} 件を取り込む` : `${props.name} を取り込む`}
          onClick={(e) => {
            // 選ぶ・外すは onClick で決める（Shift の有無を見るため）。
            e.preventDefault();
            e.stopPropagation();
            props.onToggle(position, e.shiftKey);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          onChange={() => undefined}
        />
        <span className="imp-tile-marks">
          {props.video && (
            <span className="imp-mark" title="動画">
              <Icon name="play" size={10} />
            </span>
          )}
          {props.paired && (
            <span className="imp-mark" title="RAW と同時記録の JPEG（1 枚として扱います）">
              ＋JPEG
            </span>
          )}
          {burst && (
            <button
              type="button"
              className="imp-mark burst"
              disabled={!props.foldable}
              title={
                burst.folded
                  ? `連写のまとまり（${burst.size} 件。代表は、いちばんシャープな見込みの写真）。押すと開きます`
                  : `連写のまとまり（${burst.size} 件）の 1 つ${props.foldable ? "。押すと畳みます" : ""}`
              }
              onClick={(e) => {
                e.stopPropagation();
                props.onBurst(burst.key);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {burst.folded ? `連写 ${burst.size}` : "連写"}
            </button>
          )}
          {burst?.soft && (
            <span
              className="imp-mark warn"
              title="同じ連写のいちばんシャープな写真より、ピントが甘い見込みです（サムネイルでの粗い判定。外すかどうかは、大きく表示して確かめてください）"
            >
              甘い
            </span>
          )}
          {props.unreadable && (
            <span className="imp-mark warn" title="撮影情報を読めませんでした（取り込みは試せます）">
              読めない
            </span>
          )}
          {props.imported && (
            <span className="imp-mark imported" title="同じ内容と思われるファイルが、カタログに登録済みです（取り込みのときに照合します）">
              取り込み済み
            </span>
          )}
        </span>
      </div>
      <span className="imp-tile-name">{props.name}</span>
    </div>
  );
});

/** 情報の 1 行。 */
function InfoRow(props: { label: string; value: string | null | undefined; title?: string; className?: string }) {
  if (!props.value) return null;
  return (
    <>
      <dt>{props.label}</dt>
      <dd className={props.className} title={props.title ?? props.value}>
        {props.value}
      </dd>
    </>
  );
}

// ---------------------------------------------------------------------------
// 画面
// ---------------------------------------------------------------------------

export function ImportReview() {
  const coreSettings = useApp((s) => s.catalog?.core_settings ?? null);
  const savedPrefs = useApp((s) => s.status?.settings.import ?? null);
  const [choice, setChoice] = useState<ImportChoice>(() => importChoiceFrom(coreSettings));
  const [form, setForm] = useState<ImportForm>(() => importFormFrom(savedPrefs));
  const update = useCallback((patch: Partial<ImportForm>) => setForm((f) => ({ ...f, ...patch })), []);
  const [folders, setFolders] = useState<string[]>(() => takeImportFolders() ?? []);
  // OS のフォルダの選択から選んだもの（フォルダと分かっている）。
  const [trusted, setTrusted] = useState<ReadonlySet<string>>(() => new Set());
  const [choosing, setChoosing] = useState(false);
  const kinds = usePathKinds(folders, trusted);
  const notFolders = useMemo(() => nonFolderPaths(folders, kinds), [folders, kinds]);
  // 走査するフォルダ（フォルダでないと分かったもの・見つからないものは除く）。
  const scanFolders = useMemo(
    () => folders.filter((f) => !notFolders.files.includes(f) && !notFolders.missing.includes(f)),
    [folders, notFolders],
  );
  const scanKey = JSON.stringify([scanFolders, form.recursive]);

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanError, setScanError] = useState<ErrorInfo | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Set<number>>(() => new Set());
  const [filter, setFilter] = useState<ReviewFilter>(NO_FILTER);
  const [sort, setSort] = useState<ReviewSort>("time");
  const [view, setView] = useState<"grid" | "loupe">("grid");
  /** 注目している 1 つ（代表のファイルの番号）。 */
  const [focus, setFocus] = useState<number | null>(null);
  const [tile, setTile] = useState<number>(() => {
    const v = loadStored(TILE_KEY);
    return typeof v === "number" && v >= TILE_MIN && v <= TILE_MAX ? v : TILE_DEFAULT;
  });
  const [closedSource, setClosedSource] = useState<ReadonlySet<string>>(() => new Set());
  const [closedDest, setClosedDest] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmClose, setConfirmClose] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  // 連写のまとまり（docs/burst_and_focus_design.md。コアが、撮影情報と画像の特徴を読み終えた写真から作る）。
  const [groups, setGroups] = useState<(ImportSourceGroups & { scanId: number }) | null>(null);
  /** 連写のまとまりのために、画像の特徴を裏で読んでいる途中か（読み終えた・あきらめた後は false）。 */
  const [burstBusy, setBurstBusy] = useState(false);
  /** 連写を 1 つに畳んで並べるか。 */
  const [fold, setFold] = useState<boolean>(() => loadStored(FOLD_KEY) !== false);
  /** 開いている連写のまとまり（まとまりの鍵）。 */
  const [openBursts, setOpenBursts] = useState<ReadonlySet<number>>(() => new Set());

  const preview = useNamePreview(form);
  const developPresets = usePresets((s) => s.develop);
  const presetsError = usePresets((s) => s.errors.develop ?? null);
  const presetChoice = importPresetChoice(developPresets, form.developPreset);
  const errors = useMemo(() => {
    const list = validateImportForm(form);
    return presetChoice.problem ? [...list, presetChoice.problem] : list;
  }, [form, presetChoice.problem]);

  useEffect(() => onImportFolders(setFolders), []);
  // 現像プリセット（IMP-07）の一覧（まだ読んでいなければ読む）。
  useEffect(() => {
    if (developPresets === null) void reloadPresets("develop");
  }, [developPresets]);

  // --- 走査（フォルダ・サブフォルダの設定を変えたら、読み直す） ---
  const scanSeq = useRef(0);
  // コピー先の見込みを読む関数（下で作る。走査の中から呼ぶ）。
  const planRef = useRef<(id: number, offset: number, limit: number) => Promise<void>>(async () => undefined);
  // 走査は 1 つずつ行う（前の走査の呼び出しが終わってから、次を始める）。コアが覚える走査は最後の 1 回分だけ
  // なので、同時に走らせると、古い走査が後から終わって新しい走査の結果を置き換え、画面の走査の番号で
  // サムネイル・撮影情報・選んだファイルを引けなくなる。待っている間に古くなった走査は、始めずに飛ばす。
  const scanChain = useRef<Promise<void>>(Promise.resolve());
  const loadedRef = useRef<Loaded | null>(null);
  loadedRef.current = loaded;
  // 画面を閉じたら、読んでいる途中の一覧の続きをやめる。
  useEffect(
    () => () => {
      scanSeq.current++;
    },
    [],
  );
  useEffect(() => {
    const mine = ++scanSeq.current;
    setLoaded(null);
    setSelection(new Set());
    setScanError(null);
    setDetailError(null);
    setFilter(NO_FILTER);
    setFocus(null);
    setView("grid");
    setConfirmClose(false);
    setGroups(null);
    setBurstBusy(false);
    setOpenBursts(new Set());
    const [paths, recursive] = JSON.parse(scanKey) as [string[], boolean];
    if (paths.length === 0) {
      setScanBusy(false);
      return;
    }
    setScanBusy(true);
    const run = async () => {
      // 前の走査を待っている間に、フォルダ・設定が変わっていたら始めない。
      if (mine !== scanSeq.current) return;
      try {
        const scan = await core.scanImportSources(paths, recursive);
        if (mine !== scanSeq.current) return;
        let files = scan.files;
        setLoaded({ scan, requested: paths.length, files, details: [], folders: [], foldersAlone: [], foldersEstimated: [] });
        setSelection(selectEverything(files));
        setFocus(files.length > 0 ? files[0].index : null);
        // コピー先のフォルダの仮の見込み（ファイルの更新日時から）を、撮影情報を読む前に出す。
        const estimate = (offset: number) =>
          planRef.current(scan.scan_id, offset, LIST_PAGE).catch((e) => console.warn("コピー先の見込みを読めません", e));
        void estimate(0);
        // 一覧の続き（まとまりごと）。読んだ分は、初めの状態（選んでいる）で足す。読み終えるまでは、選ぶ・外すを
        // 受け付けない（frozen）ので、利用者の操作を上書きしない。
        while (files.length < scan.listed) {
          const more = await core.importSourceFiles(scan.scan_id, files.length, LIST_PAGE);
          if (mine !== scanSeq.current) return;
          if (more.length === 0) break;
          void estimate(files.length);
          files = [...files, ...more];
          const all = files;
          setLoaded((prev) => (prev && prev.scan.scan_id === scan.scan_id ? { ...prev, files: all } : prev));
          setSelection((prev) => setFiles(prev, more.map((f) => f.index), true));
        }
      } catch (e) {
        if (mine === scanSeq.current) setScanError(toApiError(e).info);
      } finally {
        if (mine === scanSeq.current) setScanBusy(false);
      }
    };
    scanChain.current = scanChain.current.then(run, run);
  }, [scanKey]);

  const scanId = loaded?.scan.scan_id ?? null;
  const fileCount = loaded?.files.length ?? 0;
  const listing = loaded !== null && fileCount < loaded.scan.listed && scanBusy;
  const truncated = loaded?.scan.truncated ?? false;
  // 選ぶ・外すを受け付けない間: 一覧を切り詰めている（選んで取り込めない）か、一覧の続きを読んでいる途中。
  // 読んでいる途中に選ぶ・外すを受け付けると、後から届く分（初めの状態＝選んでいる）が、その操作に従わない
  // （「すべて外す」の後に届いた分が選ばれたまま取り込まれる）。読み終えるまでは、見るだけにする。
  const frozen = truncated || listing;

  // --- コピー先のフォルダの見込み（フォルダの規則で決まる。名前の規則・コピー先の場所にはよらない） ---
  const planRule = form.copy ? form.folderRule : null;
  const planRuleRef = useRef(planRule);
  planRuleRef.current = planRule;
  const fetchPlan = useCallback(async (id: number, offset: number, limit: number) => {
    const rule = planRuleRef.current;
    if (rule === null) return;
    const plan = await core.importDestinationPlan(id, { destination: "", folder_rule: rule }, offset, limit);
    if (planRuleRef.current !== rule) return;
    setLoaded((prev) => {
      if (!prev || prev.scan.scan_id !== id) return prev;
      const next = prev.folders.slice();
      const alone = prev.foldersAlone.slice();
      const estimated = prev.foldersEstimated.slice();
      for (const e of plan.entries) {
        next[e.index] = e.folder;
        alone[e.index] = e.folder_alone ?? undefined;
        estimated[e.index] = e.estimated === true;
      }
      return { ...prev, folders: next, foldersAlone: alone, foldersEstimated: estimated };
    });
  }, []);
  planRef.current = fetchPlan;
  // 規則を変えたら、作り直す。
  useEffect(() => {
    setLoaded((prev) => (prev && prev.folders.length > 0 ? { ...prev, folders: [], foldersAlone: [], foldersEstimated: [] } : prev));
    const cur = loadedRef.current;
    if (planRule === null || !cur) return;
    let alive = true;
    void (async () => {
      try {
        for (let offset = 0; alive && offset < cur.files.length; offset += LIST_PAGE) {
          await fetchPlan(cur.scan.scan_id, offset, LIST_PAGE);
        }
      } catch (e) {
        console.warn("コピー先の見込みを読めません", e);
      }
    })();
    return () => {
      alive = false;
    };
    // 走査が変わったときは、詳細を読むところ（下）が見込みも読む。
  }, [planRule, fetchPlan]);

  // --- 詳細（撮影情報・取り込み済みの見込み）を裏で読む。見えているあたりを先に ---
  const preferRef = useRef<number | null>(null);
  // 一覧を読んでいる途中か（続きが届くのを待つかどうかに使う。読めずに止まったときは待たない）。
  const scanBusyRef = useRef(scanBusy);
  scanBusyRef.current = scanBusy;
  // 読むのは走査ごとに 1 本だけ（一覧の続きが届いても、やり直さない。やり直すと、応答を待っているまとまりを
  // もう一度頼んでしまい、同じファイルの読み取りがコアに重なって積まれる）。一覧の続きを読んでいる間に手元の分を
  // 読み終えたら、続きが届くのを待つ。
  useEffect(() => {
    if (scanId === null) return;
    let alive = true;
    const failed = new Set<number>();
    void (async () => {
      for (;;) {
        const cur = loadedRef.current;
        if (!alive || !cur || cur.scan.scan_id !== scanId) return;
        const start = nextDetailChunk(cur.details, cur.files.length, preferRef.current, failed);
        if (start === null) {
          // 一覧をすべて読んでいれば終わり。まだなら、続きが届くまで少し待つ。
          if (cur.files.length >= cur.scan.listed || !scanBusyRef.current) break;
          await new Promise((r) => setTimeout(r, DETAIL_WAIT_MS));
          continue;
        }
        try {
          const details = await core.importSourceDetails(scanId, start, DETAIL_CHUNK);
          if (!alive) return;
          const merge = (prev: Loaded | null): Loaded | null => {
            if (!prev || prev.scan.scan_id !== scanId) return prev;
            const next = prev.details.slice();
            for (const d of details) next[d.index] = d;
            return { ...prev, details: next };
          };
          setLoaded(merge);
          // 状態の反映（次の描画）を待たずに次のまとまりを決められるよう、手元の写しも進める。
          loadedRef.current = merge(loadedRef.current);
          if (details.length === 0) failed.add(start);
          await fetchPlan(scanId, start, DETAIL_CHUNK);
          // RAW と JPEG の組が、まとまりの境をまたぐことがある。相手のコピー先は、組の基準の日時で決まるので、
          // 今読んだ分の相手（まとまりの外にあるもの）のコピー先も作り直す。
          for (const partner of pairPartnersOutside(loadedRef.current?.files ?? [], start, DETAIL_CHUNK)) {
            await fetchPlan(scanId, partner, 1);
          }
        } catch (e) {
          if (!alive) return;
          failed.add(start);
          setDetailError(toApiError(e).info.message);
        }
      }
      // --- 連写のまとまり: 撮影情報を読み終えてから、画像の特徴を裏で読む（撮影情報・画面のサムネイルと、
      // ワーカーを取り合わないように後にする。画面に出したサムネイルの分は、コアがすでに覚えている）。一覧を
      // 切り詰めたとき（選んで取り込めない）は調べない。
      const cur = loadedRef.current;
      if (!alive || !cur || cur.scan.scan_id !== scanId || cur.scan.truncated) return;
      // 求め直しは間隔を空ける（1 まとまり読むたびには行わない。コアは毎回、一覧の全体を見る）。
      let refreshedAt = 0;
      const refresh = async () => {
        refreshedAt = Date.now();
        const g = await core.importSourceGroups(scanId, DEFAULT_CULLING_OPTIONS);
        if (alive) setGroups({ ...g, scanId });
      };
      let errors = 0;
      setBurstBusy(true);
      try {
        await refresh();
        let attempt = 1;
        for (let offset = 0; alive && offset < cur.files.length; ) {
          try {
            const progress = await core.importSourceFeatures(scanId, offset, FEATURE_CHUNK);
            errors = 0;
            if (alive && shouldRefreshGroups(progress.read, Date.now(), refreshedAt)) await refresh();
            // ワーカーが落ちた・時間切れなどで読み残しがあれば、少し待って同じ範囲を読み直す（進んでしまうと、
            // その写真はまだ読んでいないままになり、連写のまとまりに入らない）。上限まで読み直しても残れば、進む。
            if (featureChunkStep(progress.unread, attempt) === "retry") {
              attempt++;
              await new Promise((r) => setTimeout(r, FEATURE_RETRY_WAIT_MS));
              continue;
            }
          } catch (e) {
            console.warn("連写のまとまりのための画像を読めません", e);
            if (++errors >= FEATURE_MAX_ERRORS) break;
          }
          attempt = 1;
          offset += FEATURE_CHUNK;
        }
        if (alive) await refresh();
      } catch (e) {
        console.warn("連写のまとまりを読めません", e);
      } finally {
        // 読み終えた・あきらめた後は、読み残しがあっても「調べています」を出し続けない。
        if (alive) setBurstBusy(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [scanId, fetchPlan]);

  // --- 計算 ---
  const data: ReviewData = useMemo(
    () => ({
      files: loaded?.files ?? [],
      details: loaded?.details ?? [],
      folders: loaded?.folders ?? [],
      foldersAlone: loaded?.foldersAlone ?? [],
      foldersEstimated: loaded?.foldersEstimated ?? [],
    }),
    [loaded],
  );
  const mergePairs = !choice.separateRawJpeg;
  const items = useMemo(() => reviewItems(data.files, mergePairs), [data.files, mergePairs]);
  // 組を 1 つにまとめて並べるときは、組の片方だけを選んだ状態を残さない（まとめた表示は選ばれて見えるのに、
  // 片方しか取り込まれない、ということがないように。別々に扱う設定で片方を外してから戻したとき）。
  useEffect(() => {
    if (!mergePairs) return;
    setSelection((prev) => {
      const next = mergePairSelection(data.files, prev);
      return next === prev ? prev : new Set(next);
    });
  }, [mergePairs, data.files]);
  const filtered = useMemo(
    () => visibleItems(data, items, selection, filter, sort, choice.skipDuplicates),
    [data, items, selection, filter, sort, choice.skipDuplicates],
  );
  const bursts = useMemo(
    () => (groups && loaded && groups.scanId === loaded.scan.scan_id ? burstIndex(groups.groups) : NO_BURSTS),
    [groups, loaded],
  );
  // 一覧では連写を畳む（1 枚表示では、まとまりの中も 1 枚ずつ見られるように畳まない）。
  const visible = useMemo(
    () => withBursts(filtered, bursts, fold && view === "grid", openBursts),
    [filtered, bursts, fold, view, openBursts],
  );
  const soft = useMemo(() => softFiles(data.files, bursts), [data.files, bursts]);
  const softSelected = useMemo(() => soft.filter((i) => selection.has(i)).length, [soft, selection]);
  // 連写のまとまりの中の、いちばんシャープな見込みの写真でないファイル。
  const extras = useMemo(() => burstExtras(data.files, bursts), [data.files, bursts]);
  const extrasSelected = useMemo(() => extras.filter((i) => selection.has(i)).length, [extras, selection]);
  useEffect(() => {
    saveStored(FOLD_KEY, fold);
  }, [fold]);
  const toggleBurst = useCallback((key: number) => {
    setOpenBursts((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const counts = useMemo(() => reviewCounts(data, selection, choice.skipDuplicates), [data, selection, choice.skipDuplicates]);
  const status = useMemo(() => statusCounts(data, selection), [data, selection]);
  const days = useMemo(() => dayCounts(data, selection), [data, selection]);
  const roots = loaded?.scan.roots ?? [];
  const srcTree = useMemo(() => sourceTree(roots, data.files, selection), [roots, data.files, selection]);

  // --- コピー先の内訳と状態（空き・あるフォルダ） ---
  const [destStatus, setDestStatus] = useState<{ free: number | null; existing: ReadonlyMap<string, boolean> }>(() => ({
    free: null,
    existing: new Map(),
  }));
  const breakdown = useMemo(
    () => destinationBreakdown(data, selection, choice.skipDuplicates, form.destination, destStatus.existing),
    [data, selection, choice.skipDuplicates, form.destination, destStatus.existing],
  );
  const statusKey = form.copy && form.destination ? JSON.stringify([form.destination, breakdown.folders]) : null;
  useEffect(() => {
    if (statusKey === null) {
      setDestStatus({ free: null, existing: new Map() });
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      const [destination, list] = JSON.parse(statusKey) as [string, string[]];
      core
        .importDestinationStatus(destination, ["", ...list])
        .then((s) => {
          if (!alive) return;
          const existing = new Map<string, boolean>();
          ["", ...list].forEach((f, i) => existing.set(f, s.existing[i] === true));
          setDestStatus({ free: s.free_bytes, existing });
        })
        .catch((e) => console.warn("コピー先の状態を確かめられません", e));
    }, PREVIEW_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [statusKey]);
  // コピーしないとき: 登録するフォルダ（取り込む見込みのファイルのある、取り込み元のフォルダ）。
  const registerTree = useMemo(() => {
    if (form.copy) return [];
    const files = data.files.filter((f) => countsAsImport(data, selection, f.index, choice.skipDuplicates));
    return sourceTree(roots, files, selection).filter((t) => t.total > 0);
  }, [form.copy, data, selection, choice.skipDuplicates, roots]);

  // --- 注目している 1 つ ---
  // 畳んだ連写は、含むファイルのどれに注目していても、その並べる単位に注目しているものとする（1 枚表示で
  // まとまりの中の 1 枚を見てから、一覧へ戻ったとき）。
  const position = useMemo(() => {
    if (focus === null) return -1;
    const at = visible.findIndex((it) => it.primary === focus);
    return at >= 0 ? at : visible.findIndex((it) => it.members.includes(focus));
  }, [visible, focus]);
  const focusItem = position >= 0 ? visible[position] : null;
  const focusFile = focusItem ? data.files[focusItem.primary] : null;
  const focusDetail = focusItem ? data.details[focusItem.primary] : undefined;
  const focusFolder = focusItem
    ? destinationFolderOf(data, selection, focusItem.primary, choice.skipDuplicates)
    : undefined;
  // 絞り込みで注目しているものが見えなくなったら、見えている最初のものへ移す。
  useEffect(() => {
    if (visible.length === 0) return;
    if (focus === null || position < 0) setFocus(visible[0].primary);
  }, [visible, focus, position]);

  // コピー先での名前の見込み（注目している 1 つ）。
  const copySettings: CopySettings | null = useMemo(() => copySettingsOf(form), [form]);
  const [nameGuess, setNameGuess] = useState<{ index: number; name: ImportDestinationName } | null>(null);
  const hasDetail = focusDetail !== undefined;
  const guessKey =
    scanId !== null && focusItem && hasDetail && copySettings && errors.length === 0
      ? JSON.stringify([scanId, focusItem.primary, { ...copySettings, destination: "" }])
      : null;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const skipRef = useRef(choice.skipDuplicates);
  skipRef.current = choice.skipDuplicates;
  useEffect(() => {
    if (guessKey === null) {
      setNameGuess(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      const [id, index, copy] = JSON.parse(guessKey) as [number, number, CopySettings];
      const cur = loadedRef.current;
      if (!cur) return;
      const rank = sequenceRank(cur, selectionRef.current, skipRef.current, index);
      const start = copy.rename?.sequence_start ?? 1;
      // 組の相手を取り込まないときは、自分の日時・名前で決める（取り込みは選んだファイルだけで組を作る）。
      const alone = importsAlone(cur, selectionRef.current, index, skipRef.current);
      core
        .importDestinationName(id, copy, index, start + rank, alone)
        .then((name) => alive && setNameGuess({ index, name }))
        .catch(() => alive && setNameGuess(null));
    }, PREVIEW_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // 選んでいる内容が変わると連番の見込みも変わるので、数も鍵に入れる。撮影情報を読んだ分だけ並ぶ順（仮の日時
    // → 撮影日時）も変わるので、読んだ数も鍵に入れる（読み終えたときの見込みが、取り込みの順に合う）。
    // 数が同じでも選んでいるファイルが違えば連番は変わるので、選択そのもの（変えるたびに新しい集合）も鍵に入れる。
  }, [guessKey, selection, choice.skipDuplicates, counts.detailed]);

  // --- 選ぶ・外す ---
  const anchor = useRef<number | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const toggleAt = useCallback(
    (pos: number, shift: boolean) => {
      if (frozen) return;
      const list = visibleRef.current;
      const item = list[pos];
      if (!item) return;
      setSelection((prev) => {
        // 一部だけを選んでいる（畳んだ連写）ときは、すべて選ぶ。
        const on = itemState(prev, item) !== "all";
        if (shift && anchor.current !== null) {
          const lo = Math.max(0, Math.min(anchor.current, pos));
          const hi = Math.min(list.length - 1, Math.max(anchor.current, pos));
          return setItems(prev, list.slice(lo, hi + 1), on);
        }
        return setItems(prev, [item], on);
      });
      anchor.current = pos;
      setFocus(item.primary);
    },
    [frozen],
  );
  const focusAt = useCallback((pos: number) => {
    const item = visibleRef.current[pos];
    if (!item) return;
    anchor.current = pos;
    setFocus(item.primary);
  }, []);
  const openAt = useCallback(
    (pos: number) => {
      focusAt(pos);
      setZoomed(false);
      setView("loupe");
    },
    [focusAt],
  );
  const setFocused = (on: boolean) => {
    if (frozen || !focusItem) return;
    setSelection((prev) => setItems(prev, [focusItem], on));
  };
  const setVisible = (on: boolean) => {
    if (!frozen) setSelection((prev) => setItems(prev, visible, on));
  };
  const selectOnlyKind = (kind: "photo" | "video") => {
    if (!frozen) setSelection(new Set(data.files.filter((f) => f.kind === kind).map((f) => f.index)));
  };
  // 連写はいちばんシャープな 1 枚だけ残す: まとまりのほかのファイルを外す（いちばんシャープな写真の選ぶ・外すは
  // 変えない。利用者が外していたら、外したまま）。
  const keepSharpest = () => {
    if (!frozen) setSelection((prev) => setFiles(prev, extras, false));
  };
  const dropSoft = () => {
    if (!frozen) setSelection((prev) => setFiles(prev, soft, false));
  };
  const dropImported = () => {
    if (frozen) return;
    setSelection((prev) =>
      setFiles(
        prev,
        data.files.filter((f) => data.details[f.index]?.imported).map((f) => f.index),
        false,
      ),
    );
  };

  // --- 一覧（仮想スクロール） ---
  const scrollRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const read = () => setGridWidth(el.clientWidth);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [view, loaded !== null]);
  const columns = Math.max(1, Math.floor((gridWidth - TILE_GAP) / (tile + TILE_GAP)));
  const tileHeight = Math.round((tile * 2) / 3) + TILE_LABEL;
  const rows = useMemo(() => reviewRows(data, visible, columns, sort === "time"), [data, visible, columns, sort]);
  const rowHeight = tileHeight + TILE_GAP;
  // 行の高さ・行の並びが変わったら、行の位置を計算し直させる（react-virtual は getItemKey が変わったときに
  // 計算し直す。library/Grid.tsx と同じ）。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const getItemKey = useCallback((i: number) => i, [rowHeight, rows]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: view === "grid" ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (rows[i]?.kind === "day" ? DAY_ROW : rowHeight),
    getItemKey,
    overscan: 3,
  });
  const virtualRows = virtualizer.getVirtualItems();
  // 見えている最初のサムネイルのあたりの詳細を、先に読む。
  const firstVisible = virtualRows.map((v) => rows[v.index]).find((r) => r?.kind === "items");
  preferRef.current = view === "loupe" ? focus : (firstVisible?.items[0]?.primary ?? focus);

  // 注目している行を、見えるところへ（キーで動かしたとき）。
  const scrollToFocus = useRef(false);
  useEffect(() => {
    if (!scrollToFocus.current || view !== "grid" || position < 0) return;
    scrollToFocus.current = false;
    const row = rows.findIndex((r) => r.kind === "items" && position >= r.start && position < r.start + r.items.length);
    if (row >= 0) virtualizer.scrollToIndex(row, { align: "auto" });
  }, [position, rows, view, virtualizer]);

  // --- 閉じる・取り込む ---
  const close = useCallback(() => {
    // 1 件以上を外していたら確かめる（選別の内容は保存しないため）。
    if (!confirmClose && loadedRef.current && selectionRef.current.size < loadedRef.current.files.length) {
      setConfirmClose(true);
      return;
    }
    actions.closeDialog();
  }, [confirmClose]);

  const requests = useMemo(
    () => (loaded ? folderRequests(loaded.scan, loaded.files, selection) : []),
    [loaded, selection],
  );
  const previewError = form.copy ? (preview?.error ?? null) : null;
  const nothingPicked = loaded !== null && !truncated && counts.selected === 0;
  // 一覧を最後まで読めていること（続きを読めなかったときに、読めた分だけの選択で取り込みを始めない）。
  const listedAll = loaded !== null && fileCount >= loaded.scan.listed;
  const canStart =
    loaded !== null &&
    !scanBusy &&
    listedAll &&
    requests.length > 0 &&
    errors.length === 0 &&
    previewError === null &&
    !nothingPicked;

  const start = () => {
    if (!canStart || !loaded) return;
    saveStored(LAST_FOLDER_KEY, loaded.scan.roots[0]);
    saveStored(TILE_KEY, tile);
    actions.closeDialog();
    const { options, update: settingsUpdate } = importChoiceRequest(coreSettings, choice);
    if (settingsUpdate) {
      // 選んだ設定を次の既定にする（保存できなくても、今回の取り込みは選んだ設定で行う）。
      core
        .updateSettings(settingsUpdate)
        .then((saved) => actions.setCoreSettings(saved))
        .catch((e) => actions.reportError(e, "取り込みの設定を既定として保存できません"));
    }
    // 方法・コピー先・規則・付けるものは、アプリの設定に保存して次の初めの値にする。
    appApi
      .saveImportPreferences(importPreferencesOf(form))
      .then((settings) => {
        const st = appStore.get().status;
        if (st) actions.setStatus({ ...st, settings });
      })
      .catch((e) => actions.reportError(e, "取り込みの設定を保存できません"));
    // 1 つずつ順に取り込む（途中でカタログを閉じた・取り込みが取り消されたら、残りはやめる）。選んだファイルは、
    // フォルダごとの指定で渡す。
    void actions.importFolders(
      requests.map((r) => r.folder),
      form.recursive,
      importOptionsOf(form, options),
      requests.map((r) => r.extra),
    );
  };

  // --- フォルダを選ぶ ---
  const choose = async (add: boolean) => {
    setChoosing(true);
    try {
      const last = loadStored(LAST_FOLDER_KEY);
      const from = folders[0] ?? (typeof last === "string" ? last : null);
      const p = await chooseFolder(add ? "取り込むフォルダを足す" : "取り込むフォルダを選ぶ", from);
      if (p) {
        setTrusted((prev) => new Set(prev).add(p));
        setFolders((list) => (add ? (list.includes(p) ? list : [...list, p]) : [p]));
      }
    } catch (e) {
      actions.reportError(e, "フォルダを選べません");
    } finally {
      setChoosing(false);
    }
  };
  /** 取り込み元の 1 つを除く（頼んだフォルダのうち、同じ場所のもの。見つからなければ同じ順のもの）。 */
  const removeRoot = (node: TreeNode) => {
    const norm = (p: string) => p.replace(/[\\/]+$/, "");
    setFolders((list) => {
      const kept = list.filter((f) => norm(f) !== norm(node.path));
      if (kept.length < list.length) return kept;
      const at = roots.indexOf(node.path);
      return list.length === roots.length && at >= 0 ? list.filter((_, i) => i !== at) : list;
    });
  };
  const chooseDestination = async () => {
    setChoosing(true);
    try {
      const p = await chooseFolder("コピー先のフォルダを選ぶ", form.destination || null);
      if (p) update({ destination: p });
    } catch (e) {
      actions.reportError(e, "フォルダを選べません");
    } finally {
      setChoosing(false);
    }
  };

  // --- キー ---
  const move = (delta: number) => {
    if (visible.length === 0) return;
    const from = position < 0 ? 0 : position;
    const to = Math.max(0, Math.min(visible.length - 1, from + delta));
    scrollToFocus.current = true;
    anchor.current = to;
    setFocus(visible[to].primary);
  };
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (confirmClose) setConfirmClose(false);
      else if (view === "loupe") setView("grid");
      else close();
      return;
    }
    if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    // ボタン・選択・チェック・スライダーにフォーカスがあるときは、その部品が自分で使うキーだけを譲る（Space・Enter
    // での操作、選択・スライダーの矢印）。P・X などは、どこにフォーカスがあっても効く。
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName ?? "";
    const inputType = tag === "INPUT" ? (target as HTMLInputElement).type : "";
    const arrow = e.key.startsWith("Arrow");
    if (["BUTTON", "SUMMARY", "A"].includes(tag) && (e.key === " " || e.key === "Enter")) return;
    if (tag === "SELECT" && (e.key === " " || e.key === "Enter" || arrow)) return;
    if (inputType === "checkbox" && e.key === " ") return;
    if (inputType === "range" && arrow) return;
    let handled = true;
    switch (e.key) {
      case "ArrowRight":
        move(1);
        break;
      case "ArrowLeft":
        move(-1);
        break;
      case "ArrowDown":
        if (view === "grid") move(columns);
        else handled = false;
        break;
      case "ArrowUp":
        if (view === "grid") move(-columns);
        else handled = false;
        break;
      case "p":
      case "P":
        setFocused(true);
        break;
      case "x":
      case "X":
        setFocused(false);
        break;
      case " ":
        if (focusItem) setFocused(itemState(selection, focusItem) !== "all");
        break;
      case "Enter":
        if (view === "grid" && position >= 0) openAt(position);
        else if (view === "loupe") setView("grid");
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // --- 表示 ---
  const notes = loaded ? reviewNotes(loaded.scan, loaded.requested) : [];
  const toggleSet = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };
  const statusButtons: { value: StatusFilter; label: string }[] = [
    { value: "all", label: "すべて" },
    { value: "new", label: "新しい" },
    { value: "imported", label: "取り込み済み" },
    { value: "excluded", label: "外した" },
  ];
  const focusSize = focusItem ? focusItem.members.reduce((sum, m) => sum + (data.files[m]?.size ?? 0), 0) : 0;
  const focusState = !focusItem
    ? ""
    : focusDetail === undefined
      ? "読んでいます…"
      : focusItem.members.some((m) => data.details[m]?.imported)
        ? "取り込み済みの見込み（取り込みのときに照合します）"
        : "新しい";
  const shortOfSpace = form.copy && destStatus.free !== null && counts.bytes > destStatus.free;
  const sourceMarked = focusFile ? `${focusFile.source}:${dirOf(focusFile.rel_path)}` : null;
  const strip = position >= 0 ? visible.slice(Math.max(0, position - STRIP_SIDE), position + STRIP_SIDE + 1) : [];
  const stripStart = Math.max(0, position - STRIP_SIDE);

  return (
    <div className="imp-review" role="dialog" aria-modal="true" aria-label="取り込みの選別">
      <header className="imp-top">
        <span className="imp-title">取り込みの選別</span>
        <span className="imp-top-path" title={roots.join("\n")}>
          {roots.length === 0 ? "" : roots.length === 1 ? roots[0] : `${roots[0]} ほか ${roots.length - 1} 個`}
        </span>
        <span className="imp-grow" />
        <div className="imp-seg" role="group" aria-label="表示">
          <button type="button" className={`btn small${view === "grid" ? " active" : ""}`} onClick={() => setView("grid")}>
            一覧
          </button>
          <button
            type="button"
            className={`btn small${view === "loupe" ? " active" : ""}`}
            disabled={position < 0}
            onClick={() => position >= 0 && openAt(position)}
          >
            1 枚
          </button>
        </div>
        <button type="button" className="btn small ghost icon-only" aria-label="閉じる" title="閉じる（Esc）" onClick={close}>
          <Icon name="close" />
        </button>
      </header>

      <aside className="imp-left">
        <section className="imp-section">
          <h3>取り込み元</h3>
          {folders.length === 0 ? (
            <p className="hint">フォルダを選んでください（ウィンドウへドロップしても選べます）</p>
          ) : loaded ? (
            <FolderTree
              label="取り込み元のフォルダ"
              tops={srcTree}
              closed={closedSource}
              onToggleOpen={(key) => setClosedSource((s) => toggleSet(s, key))}
              active={filter.sourceKey}
              onActivate={(key) => setFilter((f) => ({ ...f, sourceKey: key }))}
              marked={sourceMarked}
              count={(node) => ({ text: `${n(node.selected)} / ${n(node.total)}`, bar: percent(node.selected, node.total) })}
              onCheck={(node, on) => setSelection((prev) => setFiles(prev, node.indexes, on))}
              checkDisabled={frozen}
              onRemove={roots.length > 1 ? removeRoot : undefined}
            />
          ) : (
            scanFolders.map((f) => (
              <div key={f} className="imp-path" title={f}>
                {f}
              </div>
            ))
          )}
          <div className="imp-row">
            <button type="button" className="btn small" onClick={() => void choose(false)} disabled={choosing}>
              {folders.length === 0 ? "フォルダを選ぶ…" : "変更…"}
            </button>
            {folders.length > 0 && (
              <button type="button" className="btn small ghost" onClick={() => void choose(true)} disabled={choosing}>
                追加…
              </button>
            )}
          </div>
          {(notFolders.files.length > 0 || notFolders.missing.length > 0) && (
            <div className="dlg-warn">
              {notFolders.files.length > 0 && (
                <div>次のものはフォルダではありません（ファイルです）: {notFolders.files.map(baseName).join("、")}</div>
              )}
              {notFolders.missing.length > 0 && (
                <div>次のものが見つかりません（または調べられません）: {notFolders.missing.map(baseName).join("、")}</div>
              )}
              <div className="hint">取り込みはフォルダ単位です（これらは取り込みません）。</div>
            </div>
          )}
        </section>

        {loaded && days.length > 0 && (
          <section className="imp-section">
            <h3>撮影日</h3>
            <div className="imp-days">
              {days.map((d) => {
                const on = filter.day === d.day;
                return (
                  <div
                    key={d.day}
                    className={`imp-day${on ? " on" : ""}`}
                    onClick={() => setFilter((f) => ({ ...f, day: on ? null : d.day }))}
                  >
                    <TriCheck
                      state={checkState(d)}
                      label={`${dayLabel(d.day)} を選ぶ`}
                      disabled={frozen}
                      onChange={(v) => setSelection((prev) => setFiles(prev, d.indexes, v))}
                    />
                    <span className="imp-tree-name">{dayLabel(d.day)}</span>
                    <span className="imp-tree-count">
                      {n(d.selected)} / {n(d.total)}
                    </span>
                  </div>
                );
              })}
            </div>
            {counts.detailed < counts.total && (
              <p className="hint">
                撮影日時を読んでいます（{n(counts.detailed)} / {n(counts.total)}）。読むまでは、ファイルの更新日時で並べます。
              </p>
            )}
          </section>
        )}

        {loaded && (
          <section className="imp-section">
            <h3>絞り込み</h3>
            <div className="imp-chips">
              {statusButtons.map((b) => (
                <button
                  key={b.value}
                  type="button"
                  className={`btn small${filter.status === b.value ? " active" : ""}`}
                  onClick={() => setFilter((f) => ({ ...f, status: b.value }))}
                >
                  {b.label} {n(status[b.value])}
                </button>
              ))}
            </div>
            {counts.videos > 0 && counts.photos > 0 && (
              <div className="imp-chips">
                {(["all", "photo", "video"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    className={`btn small${filter.kind === k ? " active" : ""}`}
                    onClick={() => setFilter((f) => ({ ...f, kind: k }))}
                  >
                    {k === "all" ? "写真と動画" : k === "photo" ? `写真 ${n(counts.photos)}` : `動画 ${n(counts.videos)}`}
                  </button>
                ))}
              </div>
            )}
            {isFiltered(filter) && (
              <button type="button" className="btn small ghost" onClick={() => setFilter(NO_FILTER)}>
                絞り込みをやめる
              </button>
            )}
          </section>
        )}
        {notes.map((t) => (
          <div key={t} className="dlg-warn">
            {t}
          </div>
        ))}
        {detailError && <div className="dlg-warn">撮影情報を読めないファイルがあります: {detailError}</div>}
      </aside>

      <main className="imp-center">
        {loaded && <VideoToolsNotice videos={counts.videos} />}
        {view === "grid" ? (
          <>
            <div className="imp-toolbar">
              <button type="button" className="btn small" onClick={() => setVisible(true)} disabled={frozen || visible.length === 0}>
                {isFiltered(filter) ? "表示中を選ぶ" : "すべて選ぶ"}
              </button>
              <button type="button" className="btn small" onClick={() => setVisible(false)} disabled={frozen || visible.length === 0}>
                {isFiltered(filter) ? "表示中を外す" : "すべて外す"}
              </button>
              {counts.videos > 0 && counts.photos > 0 && (
                <>
                  <button type="button" className="btn small ghost" onClick={() => selectOnlyKind("photo")} disabled={frozen}>
                    写真だけ
                  </button>
                  <button type="button" className="btn small ghost" onClick={() => selectOnlyKind("video")} disabled={frozen}>
                    動画だけ
                  </button>
                </>
              )}
              {counts.selectedImported > 0 && (
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={dropImported}
                  disabled={frozen}
                  title="取り込み済みの見込みのファイルを、照合せずに取り込みの対象から外します"
                >
                  取り込み済みの見込みを外す
                </button>
              )}
              {softSelected > 0 && (
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={dropSoft}
                  disabled={frozen}
                  title="連写の中で、いちばんシャープな写真よりピントが甘い見込みの写真を、取り込みの対象から外します（サムネイルでの粗い判定です）"
                >
                  甘い見込みを外す（{n(softSelected)}）
                </button>
              )}
              {extrasSelected > 0 && (
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={keepSharpest}
                  disabled={frozen}
                  title={`連写のまとまりごとに、いちばんシャープな見込みの写真だけを残し、ほかの ${n(extrasSelected)} 件を取り込みの対象から外します（サムネイルでの粗い判定です。表情・構図は見ていません）`}
                >
                  連写は 1 枚だけ残す（{n(extrasSelected)} 件を外す）
                </button>
              )}
              <span className="imp-grow" />
              {burstBusy && <span className="muted">連写を調べています…</span>}
              {bursts.keyOf.size > 0 && (
                <label
                  className="imp-loupe-check"
                  title="続けて撮った似た写真（同じカメラ・10 秒以内・見た目が近い）を、1 つにまとめて並べます。代表は、いちばんシャープな見込みの写真です"
                >
                  <input type="checkbox" checked={fold} onChange={(e) => setFold(e.target.checked)} />
                  連写をまとめる
                </label>
              )}
              <select aria-label="並べ方" value={sort} onChange={(e) => setSort(e.target.value as ReviewSort)}>
                <option value="time">撮影日時の順</option>
                <option value="name">フォルダと名前の順</option>
              </select>
              <input
                type="range"
                className="imp-size"
                aria-label="サムネイルの大きさ"
                min={TILE_MIN}
                max={TILE_MAX}
                step={2}
                value={tile}
                onChange={(e) => setTile(Number(e.target.value))}
              />
            </div>
            <div className="imp-grid" ref={scrollRef}>
              {!loaded ? (
                <div className="imp-empty">
                  {scanBusy ? (
                    <span className="dlg-busy">
                      <span className="spinner" />
                      フォルダを読んでいます…
                    </span>
                  ) : scanError ? (
                    <ErrorBox error={scanError} title="フォルダを読めません" />
                  ) : (
                    <>
                      <p>取り込むフォルダを選ぶと、中の写真・動画をここに並べます。</p>
                      <button type="button" className="btn primary" onClick={() => void choose(false)} disabled={choosing}>
                        フォルダを選ぶ…
                      </button>
                    </>
                  )}
                </div>
              ) : visible.length === 0 ? (
                <div className="imp-empty">
                  <p>{data.files.length === 0 ? "取り込める写真・動画がありません" : "絞り込みに合うファイルがありません"}</p>
                </div>
              ) : (
                <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
                  {virtualRows.map((v) => {
                    const row = rows[v.index];
                    if (!row) return null;
                    const style = { position: "absolute" as const, top: 0, left: 0, right: 0, transform: `translateY(${v.start}px)` };
                    if (row.kind === "day") {
                      const total = row.items.reduce((s, it) => s + it.members.length, 0);
                      const picked = row.items.reduce((s, it) => s + it.members.filter((m) => selection.has(m)).length, 0);
                      return (
                        <div key={`d${v.index}`} className="imp-dayrow" style={{ ...style, height: DAY_ROW }}>
                          <TriCheck
                            state={checkState({ total, selected: picked })}
                            label={`${dayLabel(row.day)} を選ぶ`}
                            disabled={frozen}
                            onChange={(on) => setSelection((prev) => setItems(prev, row.items, on))}
                          />
                          <span className="imp-dayrow-name">{dayLabel(row.day)}</span>
                          <span className="imp-tree-count">
                            {n(picked)} / {n(total)}
                          </span>
                        </div>
                      );
                    }
                    return (
                      <div
                        key={`r${v.index}`}
                        className="imp-tiles"
                        style={{ ...style, height: rowHeight, gridTemplateColumns: `repeat(${columns}, ${tile}px)` }}
                      >
                        {row.items.map((it, i) => {
                          const f = data.files[it.primary];
                          const d = data.details[it.primary];
                          return (
                            <Tile
                              key={it.primary}
                              scanId={loaded.scan.scan_id}
                              item={it}
                              position={row.start + i}
                              name={f.name}
                              video={f.kind === "video"}
                              paired={!it.burst?.folded && it.members.length > 1}
                              burst={it.burst}
                              foldable={fold}
                              selected={itemSelected(selection, it)}
                              partial={itemState(selection, it) === "some"}
                              focused={row.start + i === position}
                              imported={it.members.some((m) => data.details[m]?.imported)}
                              unreadable={d !== undefined && d.error !== null}
                              disabled={frozen}
                              onFocus={focusAt}
                              onToggle={toggleAt}
                              onOpen={openAt}
                              onBurst={toggleBurst}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <p className="imp-keys hint">
              {listing
                ? "一覧を読んでいます。読み終えるまでは、選ぶ・外すはできません（見ることはできます）。"
                : "P＝選ぶ　X＝外す　Space＝切り替え　矢印＝移動　Enter・ダブルクリック＝1 枚表示　Shift＋クリック＝範囲をそろえる"}
            </p>
          </>
        ) : (
          <div className="imp-loupe">
            <div className="imp-toolbar">
              <button type="button" className="btn small" onClick={() => setView("grid")}>
                一覧へ戻る
              </button>
              <span className="imp-loupe-name">{focusFile?.name ?? ""}</span>
              <span className="muted">{position >= 0 ? `${n(position + 1)} / ${n(visible.length)}` : ""}</span>
              <span className="imp-grow" />
              {focusItem && (
                <label className="imp-loupe-check">
                  <input
                    type="checkbox"
                    checked={itemSelected(selection, focusItem)}
                    disabled={frozen}
                    onChange={(e) => setFocused(e.target.checked)}
                  />
                  取り込む
                </label>
              )}
            </div>
            <div className={`imp-loupe-view${zoomed ? " zoomed" : ""}`}>
              {loaded && focusItem && (
                <LoupeImage
                  key={focusItem.primary}
                  scanId={loaded.scan.scan_id}
                  index={focusItem.primary}
                  zoomed={zoomed}
                  dimmed={!itemSelected(selection, focusItem)}
                  onZoom={setZoomed}
                />
              )}
              <button type="button" className="imp-nav prev" aria-label="前へ" disabled={position <= 0} onClick={() => move(-1)}>
                <Icon name="stepBack" />
              </button>
              <button
                type="button"
                className="imp-nav next"
                aria-label="次へ"
                disabled={position < 0 || position >= visible.length - 1}
                onClick={() => move(1)}
              >
                <Icon name="stepForward" />
              </button>
            </div>
            <div className="imp-strip">
              {loaded &&
                strip.map((it, i) => (
                  <button
                    key={it.primary}
                    type="button"
                    className={`imp-strip-item${it.primary === focus ? " focus" : ""}${itemSelected(selection, it) ? " on" : ""}`}
                    title={data.files[it.primary].name}
                    onClick={() => focusAt(stripStart + i)}
                  >
                    <img src={importThumbUrl(loaded.scan.scan_id, it.primary)} alt="" loading="lazy" draggable={false} />
                  </button>
                ))}
            </div>
            <p className="imp-keys hint">
              P＝選ぶ　X＝外す　Space＝切り替え　左右＝前後　クリック＝等倍　Enter・Esc＝一覧へ戻る。動画は代表のフレームを表示します。
            </p>
          </div>
        )}
      </main>

      <aside className="imp-right">
        <section className="imp-section">
          <h3>情報</h3>
          {focusItem && focusFile ? (
            <dl className="imp-info">
              <InfoRow
                label="名前"
                value={
                  focusItem.burst?.folded
                    ? `${focusFile.name} ほか ${n(focusItem.burst.size - 1)} 件`
                    : focusItem.members.length > 1
                      ? `${focusFile.name} ＋ ${data.files[focusItem.members[1]].name}`
                      : focusFile.name
                }
              />
              <InfoRow
                label="連写"
                value={
                  !focusItem.burst
                    ? null
                    : focusItem.burst.folded
                      ? `${n(focusItem.burst.size)} 件のまとまり（代表は、いちばんシャープな見込みの写真）`
                      : `${n(focusItem.burst.size)} 件のまとまりの 1 つ${focusItem.burst.soft ? "（ピントの甘い見込み）" : ""}`
                }
              />
              <InfoRow label="大きさ" value={formatBytes(focusSize)} />
              <InfoRow
                label="撮影日時"
                value={focusDetail?.when ? `${whenText(focusDetail)}${focusDetail.by_file_time ? "（更新日時）" : ""}` : null}
                title={focusDetail?.by_file_time ? "撮影日時が分からないため、ファイルの更新日時を使います" : undefined}
              />
              <InfoRow label="カメラ" value={focusDetail?.camera} />
              <InfoRow label="レンズ" value={focusDetail?.lens} />
              <InfoRow label="露出" value={exposureText(focusDetail)} />
              <InfoRow
                label="画素数"
                value={focusDetail?.width && focusDetail.height ? `${n(focusDetail.width)} × ${n(focusDetail.height)}` : null}
              />
              <InfoRow label="長さ" value={focusDetail?.duration_s ? formatDuration(focusDetail.duration_s) : null} />
              <InfoRow label="取り込み元" value={`${roots[focusFile.source] ?? ""}`} title={`${roots[focusFile.source] ?? ""}\n${focusFile.rel_path}`} />
              <InfoRow label="場所" value={dirOf(focusFile.rel_path) || "（直下）"} title={focusFile.rel_path} />
              <InfoRow label="状態" value={focusState} />
              {focusDetail?.error && <InfoRow label="読めない" value={focusDetail.error} className="warn-text" />}
              {form.copy && (
                <>
                  <InfoRow label="コピー先" value={focusFolder === undefined ? (hasDetail ? null : "読んでいます…") : focusFolder || "（コピー先の直下）"} />
                  <InfoRow
                    label="名前の見込み"
                    value={nameGuess && nameGuess.index === focusItem.primary ? nameGuess.name.name : null}
                    title="連番・同じ名前の回避で、取り込みのときに変わることがあります"
                  />
                </>
              )}
            </dl>
          ) : (
            <p className="hint">サムネイルをクリックすると、ここに情報を出します。</p>
          )}
        </section>

        <section className="imp-section">
          <h3>{form.copy ? "コピー先の内訳" : "登録するフォルダ"}</h3>
          {!loaded ? (
            <p className="hint">フォルダを選ぶと、どのフォルダに何件入るかをここに出します。</p>
          ) : form.copy ? (
            form.destination ? (
              <>
                <FolderTree
                  label="コピー先のフォルダ"
                  tops={[breakdown.root]}
                  closed={closedDest}
                  onToggleOpen={(key) => setClosedDest((s) => toggleSet(s, key))}
                  active={filter.destination}
                  onActivate={(key) => setFilter((f) => ({ ...f, destination: key }))}
                  marked={focusFolder ?? null}
                  count={(node) => ({ text: n(node.total), bar: percent(node.total, breakdown.root.total) })}
                />
                {breakdown.estimated > 0 && (
                  <p className="hint">
                    撮影日を読んでいます（{n(breakdown.estimated)} 件は、ファイルの更新日時からの仮の見込みです。読めたところから直します）
                  </p>
                )}
                {breakdown.pending > 0 && (
                  <p className="hint">{n(breakdown.pending)} 件は、まだどのフォルダか分かりません</p>
                )}
                <div className="imp-sum">
                  <span>
                    合計 {n(counts.willImport)} 件・{formatBytes(counts.bytes)}
                  </span>
                  <span>{destStatus.free !== null ? `空き ${formatBytes(destStatus.free)}` : ""}</span>
                </div>
                {shortOfSpace && (
                  <div className="dlg-warn">コピー先の空きが、取り込むファイルの合計より少ない見込みです。</div>
                )}
                <p className="hint">
                  数は、取り込みと同じ規則で決めた見込みです。取り込みのときに読めなかった・重複と分かったファイルの分は減ります。
                </p>
              </>
            ) : (
              <p className="hint">下の設定でコピー先のフォルダを選ぶと、フォルダごとの数をここに出します。</p>
            )
          ) : (
            <>
              <FolderTree
                label="登録するフォルダ"
                tops={registerTree}
                closed={closedDest}
                onToggleOpen={(key) => setClosedDest((s) => toggleSet(s, key))}
                active={filter.sourceKey}
                onActivate={(key) => setFilter((f) => ({ ...f, sourceKey: key }))}
                marked={sourceMarked}
                count={(node) => ({ text: n(node.total), bar: percent(node.total, counts.willImport) })}
              />
              <div className="imp-sum">
                <span>
                  合計 {n(counts.willImport)} 件・{formatBytes(counts.bytes)}
                </span>
              </div>
              <p className="hint">元のファイルはコピー・移動せず、今の場所のままカタログに登録します。</p>
            </>
          )}
        </section>

        <details className="imp-section imp-settings" open>
          <summary>取り込みの設定</summary>
          <ImportSettings
            form={form}
            update={update}
            choice={choice}
            setChoice={setChoice}
            preview={preview}
            presetChoice={presetChoice}
            developPresets={developPresets}
            presetsError={presetsError}
            choosing={choosing}
            onChooseDestination={() => void chooseDestination()}
          />
          <div className="dlg-note">
            {form.copy
              ? "コピーは一時ファイルに書いてディスクに確定し、元のファイルと内容（ハッシュ）が同じことを確かめてから名前を付けます。コピー先に同じ名前のファイルがあっても上書きしません。元のファイルは変更・削除しません。"
              : "元のファイルはコピー・移動せず、今の場所のままカタログに登録します（元のファイルは変更しません）。同じフォルダをもう一度取り込んでも二重には登録しません。"}
            対象は ARW・DNG・JPEG・TIFF・PNG の写真と、MP4・MOV の動画です。設定は次に取り込むときの既定として覚えます。
          </div>
        </details>
      </aside>

      <footer className="imp-foot">
        {confirmClose ? (
          <>
            <span className="imp-foot-text">選別の内容（外したファイル）は保存されません。閉じますか？</span>
            <button type="button" className="btn" onClick={() => setConfirmClose(false)}>
              選別を続ける
            </button>
            <button type="button" className="btn danger" onClick={() => actions.closeDialog()}>
              閉じる
            </button>
          </>
        ) : (
          <>
            <span className="imp-foot-text" aria-live="polite">
              {!loaded
                ? scanBusy
                  ? "フォルダを読んでいます…"
                  : "取り込むフォルダを選んでください"
                : listing
                  ? `一覧を読んでいます…（${n(fileCount)} / ${n(loaded.scan.listed)}）`
                  : truncated
                    ? `フォルダの全体（${n(loaded.scan.total)} 件）を取り込みます`
                    : `${describeReview(counts)}・${formatBytes(counts.bytes)}`}
              {loaded && !truncated && counts.excluded > 0 && <span className="muted">　外した {n(counts.excluded)} 件</span>}
              {loaded && !listing && !truncated && (
                <span className="imp-foot-note">{describeImported(counts, choice.skipDuplicates)}</span>
              )}
            </span>
            {errors.length > 0 || previewError || nothingPicked ? (
              <span className="imp-foot-error warn-text" title={[...errors, previewError ?? ""].filter(Boolean).join("\n")}>
                {errors[0] ?? previewError ?? "取り込むファイルを 1 つ以上選んでください"}
              </span>
            ) : null}
            <button type="button" className="btn" onClick={close}>
              キャンセル
            </button>
            <button type="button" className="btn primary" disabled={!canStart} onClick={start}>
              {form.copy ? "コピーして取り込む" : "取り込む"}
            </button>
          </>
        )}
      </footer>
    </div>
  );
}

/**
 * 1 枚表示の画像（長辺 2560 のプレビュー。読めるまではサムネイルを出す）。クリックで等倍（もう一度で戻す）。
 * 等倍にしたときは、クリックした場所が中央に来るように送る。
 */
function LoupeImage(props: {
  scanId: number;
  index: number;
  zoomed: boolean;
  dimmed: boolean;
  onZoom: (zoomed: boolean) => void;
}) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const point = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !props.zoomed || !point.current) return;
    box.scrollLeft = point.current.x * box.scrollWidth - box.clientWidth / 2;
    box.scrollTop = point.current.y * box.scrollHeight - box.clientHeight / 2;
  }, [props.zoomed]);
  const src = ready && !failed ? importPreviewUrl(props.scanId, props.index) : importThumbUrl(props.scanId, props.index);
  return (
    <div
      ref={boxRef}
      className={`imp-loupe-img${props.dimmed ? " off" : ""}`}
      onClick={(e) => {
        const img = e.currentTarget.querySelector("img");
        if (img) {
          const r = img.getBoundingClientRect();
          point.current = {
            x: r.width > 0 ? Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) : 0.5,
            y: r.height > 0 ? Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) : 0.5,
          };
        }
        props.onZoom(!props.zoomed);
      }}
    >
      <img src={src} alt="" draggable={false} />
      {/* 大きいプレビューは裏で読み、読めたら差し替える。 */}
      {!ready && !failed && (
        <img
          className="imp-preload"
          src={importPreviewUrl(props.scanId, props.index)}
          alt=""
          onLoad={() => setReady(true)}
          onError={() => setFailed(true)}
        />
      )}
      {failed && <span className="imp-loupe-note">大きいプレビューを読めません（サムネイルを表示しています）</span>}
    </div>
  );
}
