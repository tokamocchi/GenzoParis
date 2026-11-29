// 取り込みの選別画面（IMP-10。docs/import_review_design.md）の計算（DOM を使わない）。
//
// コア（scan_import_sources）が、取り込み元のフォルダ（複数でもよい）の取り込める写真・動画の一覧を返す（何も
// 登録しない）。画面は、一覧の番号（ImportSourceFile の index）で、選んでいるファイル・読んだ詳細（撮影情報と
// 取り込み済みの見込み）・コピー先のフォルダの見込みを持ち、ここで並べ方・絞り込み・フォルダの木・数を計算する。
//
// 数はどれも**ファイルの数**（RAW と同時記録の JPEG の組は 2 件。取り込みの結果の「見つけたファイル」と同じ
// 数え方）。一覧に並べる単位（ReviewItem）は、組をまとめる設定のとき、RAW と JPEG を 1 つにする。

import type {
  ImportOptions,
  ImportSourceDetail,
  ImportSourceFile,
  ImportSourceGroup,
  ImportSourceScan,
} from "../api/types";

/** 選んでいるファイル（一覧の番号の集合）。 */
export type ReviewSelection = ReadonlySet<number>;

/** 画面が持つ一覧（番号で引く。詳細・コピー先の見込みは、読んだところだけ入っている）。 */
export interface ReviewData {
  files: readonly ImportSourceFile[];
  details: readonly (ImportSourceDetail | undefined)[];
  /** コピー先のフォルダの見込み（コピー先の中の相対パス。コピーしないとき・まだのものは undefined）。 */
  folders: readonly (string | undefined)[];
  /**
   * RAW と JPEG の組の相手を取り込まないときの、コピー先のフォルダの見込み（folders と違うものだけ。なければ
   * undefined）。取り込みは選んだファイルだけで組を作るので、相手がいなければ自分の日時でフォルダが決まる。
   */
  foldersAlone?: readonly (string | undefined)[];
  /**
   * コピー先のフォルダの見込みが仮のものか（撮影情報をまだ読んでいないので、ファイルの更新日時で決めた）。
   * 番号で引く。
   */
  foldersEstimated?: readonly (boolean | undefined)[];
}

/** 一覧に並べる 1 つ（1 ファイルか、RAW と JPEG の組か、畳んだ連写のまとまり）。 */
export interface ReviewItem {
  /** 代表のファイル（組なら RAW、畳んだ連写ならいちばんシャープな見込みの写真）の番号。サムネイル・注目に使う。 */
  primary: number;
  /** 含むファイルの番号（代表が先頭）。 */
  members: number[];
  /** 連写のまとまりの印（まとまりに入っていて、まとまりの写真が一覧に 2 つ以上あるとき。withBursts が付ける）。 */
  burst?: BurstMark;
}

/** 連写のまとまりの印。 */
export interface BurstMark {
  /** まとまりの鍵（まとまりの最初のファイルの番号）。 */
  key: number;
  /** 一覧にある、まとまりの並べる単位の数。 */
  size: number;
  /** 畳んでいるか（まとまりを 1 つの並べる単位にしている）。 */
  folded: boolean;
  /** ピントの甘い見込みか（畳んでいないときだけ）。 */
  soft: boolean;
}

// ---------------------------------------------------------------------------
// 並べる単位・選ぶ
// ---------------------------------------------------------------------------

/** JPEG の拡張子（genzo-catalog の JPEG_EXTENSIONS と同じ）。 */
const JPEG_EXTENSIONS = new Set(["jpg", "jpeg"]);

/**
 * 組の中の RAW の側か。組（ImportSourceFile の pair）はコアが決める（RAW と JPEG を 1 つずつ。RAW の拡張子の一覧は
 * genzo-catalog の RAW_EXTENSIONS）ので、画面は RAW の拡張子の一覧を写さず、「組の中で JPEG でないほうが RAW」と
 * 見分ける（コアが RAW の拡張子を足しても、画面がずれない）。
 */
function isRaw(name: string): boolean {
  const i = name.lastIndexOf(".");
  return !(i > 0 && JPEG_EXTENSIONS.has(name.slice(i + 1).toLowerCase()));
}

/**
 * 一覧に並べる単位（一覧の番号の順）。`mergePairs` なら、RAW と同時記録の JPEG の組を 1 つにまとめる（代表は RAW）。
 */
export function reviewItems(files: readonly ImportSourceFile[], mergePairs: boolean): ReviewItem[] {
  const items: ReviewItem[] = [];
  for (const f of files) {
    const partner = mergePairs && f.pair !== null ? files[f.pair] : undefined;
    if (partner && partner.pair === f.index) {
      // 組の JPEG は、RAW の側でまとめる。
      if (!isRaw(f.name) && isRaw(partner.name)) continue;
      if (isRaw(f.name)) {
        items.push({ primary: f.index, members: [f.index, partner.index] });
        continue;
      }
    }
    items.push({ primary: f.index, members: [f.index] });
  }
  return items;
}

/** すべてを選んだ状態。 */
export function selectEverything(files: readonly ImportSourceFile[]): Set<number> {
  return new Set(files.map((f) => f.index));
}

/**
 * RAW と JPEG の組を 1 つにまとめて並べるときの選択にそろえる: 組の片方だけを選んでいたら、両方を選ぶ（まとめた
 * 表示は「どれかを選んでいれば選ばれている」なので、表示と取り込むファイルを合わせる。別々に扱う設定で片方を
 * 外してから、まとめる設定に戻したとき）。変わらなければ、渡した集合をそのまま返す。
 */
export function mergePairSelection(files: readonly ImportSourceFile[], selection: ReviewSelection): ReviewSelection {
  let next: Set<number> | null = null;
  for (const f of files) {
    const pair = f.pair;
    if (pair === null || files[pair]?.pair !== f.index) continue;
    if (selection.has(f.index) && !selection.has(pair)) {
      next ??= new Set(selection);
      next.add(pair);
    }
  }
  return next ?? selection;
}

// ---------------------------------------------------------------------------
// 連写のまとまり（docs/burst_and_focus_design.md）
// ---------------------------------------------------------------------------

/** 連写のまとまりを、ファイルの番号で引く表。 */
export interface BurstIndex {
  /** ファイルの番号 → まとまりの鍵（まとまりの最初のファイルの番号）。 */
  keyOf: ReadonlyMap<number, number>;
  /** まとまりの鍵 → いちばんシャープな見込みのファイルの番号。 */
  sharpest: ReadonlyMap<number, number>;
  /** ピントの甘い見込みのファイルの番号（調べた側）。 */
  soft: ReadonlySet<number>;
}

/** まとまりなし。 */
export const NO_BURSTS: BurstIndex = { keyOf: new Map(), sharpest: new Map(), soft: new Set() };

/** コアの返したまとまりから、表を作る。 */
export function burstIndex(groups: readonly ImportSourceGroup[]): BurstIndex {
  const keyOf = new Map<number, number>();
  const sharpest = new Map<number, number>();
  const soft = new Set<number>();
  for (const g of groups) {
    if (g.indexes.length === 0) continue;
    const key = g.indexes[0];
    for (const i of g.indexes) keyOf.set(i, key);
    sharpest.set(key, g.sharpest);
    for (const i of g.soft) soft.add(i);
  }
  return { keyOf, sharpest, soft };
}

/**
 * 並べた順の並べる単位に、連写のまとまりの印を付ける。`fold` なら、開いている（`open` に鍵がある）もの以外の
 * まとまりを、1 つの並べる単位に畳む（まとまりの最初の位置に置く。代表は、いちばんシャープな見込みの写真を含む
 * もの。それが一覧になければ最初のもの）。絞り込みの後の一覧に使うので、畳むのは一覧にあるものだけ。まとまりの
 * 写真が一覧に 1 つしかなければ、印を付けない。
 */
export function withBursts(
  visible: readonly ReviewItem[],
  bursts: BurstIndex,
  fold: boolean,
  open: ReadonlySet<number> = new Set(),
): ReviewItem[] {
  if (bursts.keyOf.size === 0) return visible as ReviewItem[];
  const byKey = new Map<number, ReviewItem[]>();
  for (const it of visible) {
    const key = bursts.keyOf.get(it.primary);
    if (key === undefined) continue;
    const list = byKey.get(key);
    if (list) list.push(it);
    else byKey.set(key, [it]);
  }
  const out: ReviewItem[] = [];
  const placed = new Set<number>();
  for (const it of visible) {
    const key = bursts.keyOf.get(it.primary);
    const list = key === undefined ? undefined : byKey.get(key);
    if (key === undefined || !list || list.length < 2) {
      out.push(it);
      continue;
    }
    if (!fold || open.has(key)) {
      const soft = it.members.some((m) => bursts.soft.has(m));
      out.push({ ...it, burst: { key, size: list.length, folded: false, soft } });
      continue;
    }
    if (placed.has(key)) continue;
    placed.add(key);
    const best = bursts.sharpest.get(key);
    const lead = list.find((x) => best !== undefined && x.members.includes(best)) ?? list[0];
    const members = [...lead.members, ...list.filter((x) => x !== lead).flatMap((x) => x.members)];
    out.push({ primary: lead.primary, members, burst: { key, size: list.length, folded: true, soft: false } });
  }
  return out;
}

/**
 * ピントの甘い見込みのファイル（RAW と JPEG の組は、相手も含む。組を 1 枚として扱うときに、片方だけを外さない）。
 */
export function softFiles(files: readonly ImportSourceFile[], bursts: BurstIndex): number[] {
  const out = new Set<number>();
  for (const i of bursts.soft) {
    out.add(i);
    const pair = files[i]?.pair ?? null;
    if (pair !== null && files[pair]?.pair === i) out.add(pair);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * 連写のまとまりの中の、いちばんシャープな見込みの写真でないファイル（「連写はいちばんシャープな 1 枚だけ残す」で
 * 外すもの）。いちばんシャープな写真と、その RAW と JPEG の組の相手は残す（組を 1 枚として扱うときに、片方だけを
 * 外さない）。
 */
export function burstExtras(files: readonly ImportSourceFile[], bursts: BurstIndex): number[] {
  const out: number[] = [];
  for (const [i, key] of bursts.keyOf) {
    const best = bursts.sharpest.get(key);
    if (best === undefined || i === best) continue;
    const pair = files[best]?.pair ?? null;
    if (pair === i && files[i]?.pair === best) continue;
    out.push(i);
  }
  return out.sort((a, b) => a - b);
}

/**
 * 連写のまとまりを求め直す間隔（ミリ秒。仮置き）。コアは求め直すたびに一覧の全体を見るので、特徴を 1 まとまり
 * 読むたびには求め直さない（件数が多いと、求め直しの回数も 1 回の重さも増える）。読み終えたときに、もう 1 回
 * 求め直す。
 */
export const GROUP_REFRESH_MS = 2000;

/** 連写のまとまりを求め直すか（新しく読めた特徴があり、前に求め直してから間隔が空いている）。 */
export function shouldRefreshGroups(read: number, nowMs: number, lastMs: number): boolean {
  return read > 0 && nowMs - lastMs >= GROUP_REFRESH_MS;
}

/** 画像の特徴の、同じ範囲を読み直す回数の上限（ワーカーが落ちた・時間切れなどで、読み残しがあるとき）。 */
export const FEATURE_RETRIES = 2;

/**
 * 画像の特徴を 1 回読んだ後に、次にすること: 読み残し（`unread`）があり、まだ読み直せる（`attempt` は、この範囲を
 * 読んだ回数。1 から）なら同じ範囲を読み直す（"retry"）。なければ次の範囲へ進む（"next"）。読み直しても残った
 * 範囲は、あきらめて進む（その写真は、連写のまとまりに入らない）。
 */
export function featureChunkStep(unread: number, attempt: number): "retry" | "next" {
  return unread > 0 && attempt <= FEATURE_RETRIES ? "retry" : "next";
}

/** 並べる単位の選ばれ方（含むファイルの、すべて・一部・なし）。 */
export function itemState(selection: ReviewSelection, item: ReviewItem): "all" | "some" | "none" {
  let on = 0;
  for (const m of item.members) if (selection.has(m)) on++;
  return on === 0 ? "none" : on === item.members.length ? "all" : "some";
}

/** 並べる単位が選ばれているか（含むファイルのどれかを選んでいれば選ばれている）。 */
export function itemSelected(selection: ReviewSelection, item: ReviewItem): boolean {
  return item.members.some((m) => selection.has(m));
}

/** 並べる単位（複数でもよい）を、選ぶ（`on`）・外す。 */
export function setItems(selection: ReviewSelection, items: readonly ReviewItem[], on: boolean): Set<number> {
  const next = new Set(selection);
  for (const it of items) {
    for (const m of it.members) {
      if (on) next.add(m);
      else next.delete(m);
    }
  }
  return next;
}

/** ファイル（番号の一覧）を、選ぶ（`on`）・外す。 */
export function setFiles(selection: ReviewSelection, indexes: Iterable<number>, on: boolean): Set<number> {
  const next = new Set(selection);
  for (const i of indexes) {
    if (on) next.add(i);
    else next.delete(i);
  }
  return next;
}

// ---------------------------------------------------------------------------
// 日時・絞り込み・並べ方
// ---------------------------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * 並べ方・日付の見出しに使う日時（"2026-11-21T10:42:07" の形の現地の時刻。文字列の比較で時刻順になる）。詳細を
 * 読んでいればその日時（撮影日時。なければコアが更新日時で代えたもの）、まだなら更新日時（この端末の時刻帯で
 * 読む。詳細を読むまでの仮の値）。どちらもなければ ""。
 */
export function whenOf(file: ImportSourceFile, detail: ImportSourceDetail | undefined): string {
  if (detail?.when) return detail.when.slice(0, 19);
  if (!file.modified) return "";
  const d = new Date(file.modified);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 日付（"2026-11-21"。分からなければ ""）。 */
export function dayOf(file: ImportSourceFile, detail: ImportSourceDetail | undefined): string {
  return whenOf(file, detail).slice(0, 10);
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/** 日付の見出し（"2026-11-21（土）"。分からなければ「日付不明」）。 */
export function dayLabel(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return "日付不明";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return `${day}（${WEEKDAYS[d.getDay()]}）`;
}

/** 状態での絞り込み。 */
export type StatusFilter = "all" | "new" | "imported" | "excluded";
/** 種類での絞り込み。 */
export type KindFilter = "all" | "photo" | "video";
/** 並べ方。 */
export type ReviewSort = "time" | "name";

/** 一覧の絞り込み。 */
export interface ReviewFilter {
  status: StatusFilter;
  kind: KindFilter;
  /** 取り込み元のフォルダ（木の行の鍵。sourceKey。その下も含む）。 */
  sourceKey: string | null;
  /** 撮影日（"2026-11-21"。"" は日付不明）。 */
  day: string | null;
  /** コピー先のフォルダ（コピー先の中の相対パス。その下も含む）。 */
  destination: string | null;
}

/** 絞り込みなし。 */
export const NO_FILTER: ReviewFilter = { status: "all", kind: "all", sourceKey: null, day: null, destination: null };

/** 絞り込んでいるか。 */
export function isFiltered(f: ReviewFilter): boolean {
  return f.status !== "all" || f.kind !== "all" || f.sourceKey !== null || f.day !== null || f.destination !== null;
}

/** 相対パス（区切りは /）のフォルダの部分（直下なら ""）。 */
export function dirOf(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i < 0 ? "" : relPath.slice(0, i);
}

/** フォルダ `dir` が `parent` か、その下か（どちらも / 区切りの相対パス。"" は根）。 */
export function isUnder(dir: string, parent: string): boolean {
  return parent === "" || dir === parent || dir.startsWith(`${parent}/`);
}

/** 取り込み元の木の行の鍵（取り込み元の番号と、その中のフォルダの相対パス）。 */
export function sourceKey(source: number, dir: string): string {
  return `${source}:${dir}`;
}

function parseSourceKey(key: string): { source: number; dir: string } {
  const i = key.indexOf(":");
  return { source: Number(key.slice(0, i)), dir: key.slice(i + 1) };
}

/** ファイルが絞り込みに合うか（状態・コピー先の絞り込みを除く。フォルダ・日付・種類）。 */
function fileInScope(data: ReviewData, i: number, filter: ReviewFilter): boolean {
  const f = data.files[i];
  if (filter.kind !== "all" && f.kind !== filter.kind) return false;
  if (filter.sourceKey !== null) {
    const { source, dir } = parseSourceKey(filter.sourceKey);
    if (f.source !== source || !isUnder(dirOf(f.rel_path), dir)) return false;
  }
  if (filter.day !== null && dayOf(f, data.details[i]) !== filter.day) return false;
  return true;
}

/**
 * 絞り込みに合う並べる単位を、並べ方の順にして返す。状態の絞り込みは、「新しい」＝取り込み済みの見込みでない
 * （詳細をまだ読んでいないものも含む）、「取り込み済み」＝見込みがある、「外した」＝選んでいない。
 */
export function visibleItems(
  data: ReviewData,
  items: readonly ReviewItem[],
  selection: ReviewSelection,
  filter: ReviewFilter,
  sort: ReviewSort,
  skipDuplicates = false,
): ReviewItem[] {
  const out = items.filter((it) => {
    if (!fileInScope(data, it.primary, filter)) return false;
    // コピー先での絞り込みは、コピー先の木（destinationBreakdown）と同じ決め方のフォルダで行う（RAW と JPEG の
    // 組の相手を取り込まないときは、自分の日時で決めたフォルダ）。含むファイルのどれかが合えば出す。
    if (filter.destination !== null) {
      const under = it.members.some((m) => {
        const folder = destinationFolderOf(data, selection, m, skipDuplicates);
        return folder !== undefined && isUnder(folder, filter.destination as string);
      });
      if (!under) return false;
    }
    switch (filter.status) {
      case "new":
        return !it.members.some((m) => data.details[m]?.imported);
      case "imported":
        return it.members.some((m) => data.details[m]?.imported);
      case "excluded":
        return !itemSelected(selection, it);
      default:
        return true;
    }
  });
  if (sort === "name") return out;
  const key = new Map<number, string>();
  for (const it of out) key.set(it.primary, whenOf(data.files[it.primary], data.details[it.primary]));
  // 日時の順（同じなら一覧の順）。日時の分からないものは最後。
  return out.sort((a, b) => {
    const ka = key.get(a.primary) ?? "";
    const kb = key.get(b.primary) ?? "";
    if (ka !== kb) {
      if (ka === "") return 1;
      if (kb === "") return -1;
      return ka < kb ? -1 : 1;
    }
    return a.primary - b.primary;
  });
}

/** 一覧の行（日付の見出しか、サムネイルの 1 段）。 */
export type ReviewRow =
  | { kind: "day"; day: string; items: ReviewItem[] }
  | { kind: "items"; items: ReviewItem[]; start: number };

/**
 * 並べる単位を、1 段 `columns` 個の行にする。日時の順のときは、日付が変わるところに見出しの行を入れる
 * （見出しには、その日のすべての並べる単位を持たせる。まとめて選ぶ・数に使う）。`start` は、並べた順の中の
 * 段の最初の位置。
 */
export function reviewRows(
  data: ReviewData,
  visible: readonly ReviewItem[],
  columns: number,
  byDay: boolean,
): ReviewRow[] {
  const cols = Math.max(1, Math.floor(columns));
  const rows: ReviewRow[] = [];
  let i = 0;
  while (i < visible.length) {
    let end = visible.length;
    if (byDay) {
      const day = dayOf(data.files[visible[i].primary], data.details[visible[i].primary]);
      end = i + 1;
      while (end < visible.length && dayOf(data.files[visible[end].primary], data.details[visible[end].primary]) === day) {
        end++;
      }
      rows.push({ kind: "day", day, items: visible.slice(i, end) });
    }
    for (let s = i; s < end; s += cols) {
      rows.push({ kind: "items", items: visible.slice(s, Math.min(end, s + cols)), start: s });
    }
    i = end;
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 数
// ---------------------------------------------------------------------------

/** 一覧の数（どれもファイルの数）。 */
export interface ReviewCounts {
  total: number;
  photos: number;
  videos: number;
  /** 選んでいる数。 */
  selected: number;
  /** 外している数。 */
  excluded: number;
  /** 取り込み済みの見込みの数（選んでいるか・いないかによらない）。 */
  imported: number;
  /** 選んでいるうち、取り込み済みの見込みの数。 */
  selectedImported: number;
  /** 取り込む見込みの数（選んでいる数。重複を取り込まない設定なら、取り込み済みの見込みを除く）。 */
  willImport: number;
  /** 取り込む見込みのファイルの大きさの合計（バイト。大きさの分からないものは 0 として数える）。 */
  bytes: number;
  /** 詳細を読んだ数。 */
  detailed: number;
}

/** 取り込む見込みに数えるか（選んでいて、重複を取り込まない設定なら取り込み済みの見込みでない）。 */
export function countsAsImport(
  data: ReviewData,
  selection: ReviewSelection,
  i: number,
  skipDuplicates: boolean,
): boolean {
  return selection.has(i) && !(skipDuplicates && data.details[i]?.imported === true);
}

/**
 * RAW と JPEG の組の相手を取り込まないか（組でなければ false）。取り込みは、選んだファイルだけで組を作る。
 */
export function importsAlone(
  data: ReviewData,
  selection: ReviewSelection,
  i: number,
  skipDuplicates: boolean,
): boolean {
  const pair = data.files[i]?.pair ?? null;
  return pair !== null && !countsAsImport(data, selection, pair, skipDuplicates);
}

/**
 * コピー先のフォルダの見込み（まだなら undefined）。RAW と JPEG の組は、相手も取り込むなら組の基準の日時、
 * 相手を取り込まないなら自分の日時で決めたもの。
 */
export function destinationFolderOf(
  data: ReviewData,
  selection: ReviewSelection,
  i: number,
  skipDuplicates: boolean,
): string | undefined {
  const folder = data.folders[i];
  if (folder === undefined) return undefined;
  const alone = data.foldersAlone?.[i];
  return alone !== undefined && importsAlone(data, selection, i, skipDuplicates) ? alone : folder;
}

/** 一覧の数。 */
export function reviewCounts(data: ReviewData, selection: ReviewSelection, skipDuplicates: boolean): ReviewCounts {
  const c: ReviewCounts = {
    total: data.files.length,
    photos: 0,
    videos: 0,
    selected: 0,
    excluded: 0,
    imported: 0,
    selectedImported: 0,
    willImport: 0,
    bytes: 0,
    detailed: 0,
  };
  for (const f of data.files) {
    const d = data.details[f.index];
    if (f.kind === "photo") c.photos++;
    else c.videos++;
    if (d) c.detailed++;
    if (d?.imported) c.imported++;
    if (selection.has(f.index)) {
      c.selected++;
      if (d?.imported) c.selectedImported++;
    } else {
      c.excluded++;
    }
    if (countsAsImport(data, selection, f.index, skipDuplicates)) {
      c.willImport++;
      c.bytes += f.size ?? 0;
    }
  }
  return c;
}

/** 状態の絞り込みの、それぞれの数（ファイルの数。ボタンに出す）。 */
export function statusCounts(data: ReviewData, selection: ReviewSelection): Record<StatusFilter, number> {
  let imported = 0;
  let excluded = 0;
  for (const f of data.files) {
    if (data.details[f.index]?.imported) imported++;
    if (!selection.has(f.index)) excluded++;
  }
  return { all: data.files.length, new: data.files.length - imported, imported, excluded };
}

/** 撮影日ごとの数（日付の順。日付不明は最後）。 */
export interface DayCount {
  day: string;
  total: number;
  selected: number;
  indexes: number[];
}

/** 撮影日ごとの「選んだ数 / 全体」。 */
export function dayCounts(data: ReviewData, selection: ReviewSelection): DayCount[] {
  const map = new Map<string, DayCount>();
  for (const f of data.files) {
    const day = dayOf(f, data.details[f.index]);
    let c = map.get(day);
    if (!c) {
      c = { day, total: 0, selected: 0, indexes: [] };
      map.set(day, c);
    }
    c.total++;
    c.indexes.push(f.index);
    if (selection.has(f.index)) c.selected++;
  }
  return [...map.values()].sort((a, b) => (a.day === "" ? 1 : b.day === "" ? -1 : a.day < b.day ? -1 : 1));
}

// ---------------------------------------------------------------------------
// フォルダの木
// ---------------------------------------------------------------------------

/** フォルダの木の 1 つ（取り込み元・コピー先で共通）。数は、その下のフォルダの分を含む。 */
export interface TreeNode {
  /** 行の鍵（取り込み元は sourceKey、コピー先はコピー先の中の相対パス）。 */
  key: string;
  /** 表示名（根はフォルダのパス）。 */
  name: string;
  /** フォルダの場所（title に使う）。 */
  path: string;
  depth: number;
  /** 全体の数（コピー先の木では、今回コピーされる数）。 */
  total: number;
  /** 選んでいる数（コピー先の木では total と同じ）。 */
  selected: number;
  /** その下のファイルの番号（まとめて選ぶ・外すのに使う。コピー先の木では空）。 */
  indexes: number[];
  /** すでにあるフォルダか（コピー先の木だけ。確かめていなければ undefined）。 */
  exists?: boolean;
  children: TreeNode[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortTree(node: TreeNode): void {
  node.children.sort((a, b) => collator.compare(a.name, b.name));
  for (const c of node.children) sortTree(c);
}

function joinPath(root: string, rel: string): string {
  if (rel === "") return root;
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}`;
}

/**
 * 取り込み元のフォルダの木（根は取り込み元のフォルダ。取り込めるファイルのあるフォルダと、その上のフォルダだけ）。
 * それぞれに「選んだ数 / 全体」（下のフォルダの分を含む）。
 */
export function sourceTree(
  roots: readonly string[],
  files: readonly ImportSourceFile[],
  selection: ReviewSelection,
): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  const tops: TreeNode[] = roots.map((root, source) => {
    const node: TreeNode = {
      key: sourceKey(source, ""),
      name: root,
      path: root,
      depth: 0,
      total: 0,
      selected: 0,
      indexes: [],
      children: [],
    };
    nodes.set(node.key, node);
    return node;
  });
  for (const f of files) {
    const top = tops[f.source];
    if (!top) continue;
    const on = selection.has(f.index);
    const add = (n: TreeNode) => {
      n.total++;
      if (on) n.selected++;
      n.indexes.push(f.index);
    };
    add(top);
    const dir = dirOf(f.rel_path);
    if (dir === "") continue;
    let parent = top;
    let rel = "";
    for (const part of dir.split("/")) {
      rel = rel === "" ? part : `${rel}/${part}`;
      const key = sourceKey(f.source, rel);
      let node = nodes.get(key);
      if (!node) {
        node = {
          key,
          name: part,
          path: joinPath(roots[f.source], rel),
          depth: parent.depth + 1,
          total: 0,
          selected: 0,
          indexes: [],
          children: [],
        };
        nodes.set(key, node);
        parent.children.push(node);
      }
      add(node);
      parent = node;
    }
  }
  for (const t of tops) sortTree(t);
  return tops;
}

/** コピー先の内訳。 */
export interface DestinationBreakdown {
  /** コピー先のフォルダの木（根はコピー先。数は今回コピーされる数）。コピーされるものがなければ子はない。 */
  root: TreeNode;
  /** 取り込む見込みのうち、コピー先のフォルダの見込みがまだない（更新日時も分からない）数。 */
  pending: number;
  /**
   * 木に数えたうち、仮の見込み（撮影情報をまだ読んでいないので、ファイルの更新日時で決めた）の数。撮影情報を
   * 読むと、別のフォルダへ移ることがある。
   */
  estimated: number;
  /** 木に出したフォルダ（コピー先の中の相対パス。あるかどうかをコアに確かめるのに渡す）。 */
  folders: string[];
}

/**
 * コピー先のフォルダの木と数（取り込む見込みのファイルを、コピー先のフォルダの見込みごとに数える）。`existing` は、
 * フォルダ（コピー先の中の相対パス）がすでにあるか（確かめたものだけ）。
 */
export function destinationBreakdown(
  data: ReviewData,
  selection: ReviewSelection,
  skipDuplicates: boolean,
  destination: string,
  existing: ReadonlyMap<string, boolean>,
): DestinationBreakdown {
  const root: TreeNode = {
    key: "",
    name: destination,
    path: destination,
    depth: 0,
    total: 0,
    selected: 0,
    indexes: [],
    exists: existing.get(""),
    children: [],
  };
  const nodes = new Map<string, TreeNode>([["", root]]);
  let pending = 0;
  let estimated = 0;
  for (const f of data.files) {
    if (!countsAsImport(data, selection, f.index, skipDuplicates)) continue;
    const folder = destinationFolderOf(data, selection, f.index, skipDuplicates);
    if (folder === undefined) {
      pending++;
      continue;
    }
    if (data.foldersEstimated?.[f.index]) estimated++;
    root.total++;
    root.selected++;
    if (folder === "") continue;
    let parent = root;
    let rel = "";
    for (const part of folder.split("/")) {
      rel = rel === "" ? part : `${rel}/${part}`;
      let node = nodes.get(rel);
      if (!node) {
        node = {
          key: rel,
          name: part,
          path: joinPath(destination, rel),
          depth: parent.depth + 1,
          total: 0,
          selected: 0,
          indexes: [],
          exists: existing.get(rel),
          children: [],
        };
        nodes.set(rel, node);
        parent.children.push(node);
      }
      node.total++;
      node.selected++;
      parent = node;
    }
  }
  sortTree(root);
  const folders = [...nodes.keys()].filter((k) => k !== "");
  folders.sort();
  return { root, pending, estimated, folders };
}

/** 木を、表示する行の順（開いている行の子だけ）に並べる。`closed` は閉じている行の鍵。 */
export function flattenTree(tops: readonly TreeNode[], closed: ReadonlySet<string>): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (n: TreeNode) => {
    out.push(n);
    if (!closed.has(n.key)) for (const c of n.children) walk(c);
  };
  for (const t of tops) walk(t);
  return out;
}

/** チェックの状態（すべて選んでいる・一部・すべて外している）。 */
export function checkState(node: Pick<TreeNode, "total" | "selected">): "all" | "some" | "none" {
  if (node.selected === 0) return "none";
  return node.selected >= node.total ? "all" : "some";
}

/** 割合（0〜100 の整数。分母が 0 なら 0）。細い帯の幅に使う。 */
export function percent(part: number, whole: number): number {
  if (!(whole > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
}

// ---------------------------------------------------------------------------
// 名前の見込みの連番・取り込みの指定
// ---------------------------------------------------------------------------

/**
 * `index` のファイルの、コピー先での連番の見込み（0 から数えた順位。開始番号は足していない）。取り込みは、
 * 取り込み元の順に 1 フォルダずつ、その中は撮影日時の順（同じなら場所の順）に、RAW と JPEG の組を 1 つと数えて
 * 連番を付ける（次のフォルダは続きから）。取り込む見込みのもの（countsAsImport）だけを数える。詳細を読む途中の
 * ものは仮の日時で数えるので、見込み。
 */
export function sequenceRank(
  data: ReviewData,
  selection: ReviewSelection,
  skipDuplicates: boolean,
  index: number,
): number {
  // 連番は、設定によらず RAW と JPEG の組を 1 つに数える（コピー取り込みの名前の付け方）。
  const groups = reviewItems(data.files, true);
  const mine = groups.find((g) => g.members.includes(index));
  if (!mine) return 0;
  // 取り込みは、選んだファイルだけで組を作る。並べる日時は、取り込む見込みのファイルのうち、組の基準（コピー取り込みの
  // Group::basis と同じ: 撮影日時の分かる最初のファイル。なければ最初のファイル）のもの。場所は最初のファイルのもの。
  // 注目しているファイルは、取り込む見込みでなくても数える（外しているファイルの名前の見込みも出すため）。
  const keyOf = (g: ReviewItem): [number, string, string] => {
    const live = g.members.filter(
      (m) => (g === mine && m === index) || countsAsImport(data, selection, m, skipDuplicates),
    );
    const members = live.length > 0 ? live : g.members;
    // 読めなかったファイル（日時がない）は基準にしない。
    const basis =
      members.find((m) => data.details[m]?.by_file_time === false && data.details[m]?.when != null) ?? members[0];
    const f = data.files[members[0]];
    return [f.source, whenOf(data.files[basis], data.details[basis]), f.rel_path];
  };
  const [ms, mw, mp] = keyOf(mine);
  let rank = 0;
  for (const g of groups) {
    if (g === mine) continue;
    if (!g.members.some((m) => countsAsImport(data, selection, m, skipDuplicates))) continue;
    const [s, w, p] = keyOf(g);
    if (s < ms || (s === ms && (w < mw || (w === mw && p < mp)))) rank++;
  }
  return rank;
}

/** 1 つの取り込み元のフォルダの取り込みの指定。 */
export interface FolderRequest {
  folder: string;
  /** そのフォルダだけに足す指定（選んだファイル。すべて選んでいれば何もない）。 */
  extra: Pick<ImportOptions, "only" | "only_scan">;
}

/**
 * 取り込み元のフォルダごとの、取り込みの指定（選んだファイルが 1 つもないフォルダは除く）。
 *
 * - すべて選んでいる・一覧を切り詰めている（選んで取り込めない）なら、何も足さない（フォルダの全体を取り込む）。
 * - 取り込み元が 1 つなら、走査の番号と一覧の番号で渡す（only_scan。コアが取り込みを始めるときに相対パスに直す）。
 * - 取り込み元が複数なら、フォルダごとの相対パスの一覧で渡す（only）。2 つ目以降のフォルダの取り込みは前の
 *   フォルダが終わってから始まるので、その間にコアが覚えている走査が変わっても困らないようにする。
 */
export function folderRequests(
  scan: Pick<ImportSourceScan, "scan_id" | "roots" | "truncated">,
  files: readonly ImportSourceFile[],
  selection: ReviewSelection,
): FolderRequest[] {
  const all = files.every((f) => selection.has(f.index));
  if (scan.truncated || all) return scan.roots.map((folder) => ({ folder, extra: {} }));
  const picked = files.filter((f) => selection.has(f.index));
  if (scan.roots.length === 1) {
    if (picked.length === 0) return [];
    return [
      { folder: scan.roots[0], extra: { only_scan: { scan_id: scan.scan_id, indexes: picked.map((f) => f.index) } } },
    ];
  }
  const out: FolderRequest[] = [];
  scan.roots.forEach((folder, source) => {
    const only = picked.filter((f) => f.source === source).map((f) => f.rel_path);
    if (only.length > 0) out.push({ folder, extra: { only } });
  });
  return out;
}

// ---------------------------------------------------------------------------
// 詳細を読む順
// ---------------------------------------------------------------------------

/** 詳細を 1 回に読む数（仮置き: 48。genzo-api の MAX_IMPORT_DETAIL_BATCH 以下）。 */
export const DETAIL_CHUNK = 48;
/** 一覧・コピー先の見込みを 1 回に読む数（genzo-api の IMPORT_SCAN_PAGE と同じ）。 */
export const LIST_PAGE = 2000;

/**
 * 次に詳細を読むまとまりの、最初の番号（まとまりは DETAIL_CHUNK ごと）。`prefer`（画面に見えている番号）の
 * まとまりがまだならそれ、読んであれば先頭から最初のまだのまとまり。すべて読んであれば null。
 */
export function nextDetailChunk(
  details: readonly (ImportSourceDetail | undefined)[],
  total: number,
  prefer: number | null,
  failed: ReadonlySet<number> = new Set(),
): number | null {
  const pendingAt = (start: number) => {
    if (failed.has(start)) return false;
    for (let i = start; i < Math.min(total, start + DETAIL_CHUNK); i++) if (details[i] === undefined) return true;
    return false;
  };
  if (prefer !== null && prefer >= 0 && prefer < total) {
    const start = Math.floor(prefer / DETAIL_CHUNK) * DETAIL_CHUNK;
    if (pendingAt(start)) return start;
  }
  for (let start = 0; start < total; start += DETAIL_CHUNK) if (pendingAt(start)) return start;
  return null;
}

/**
 * 一覧の `start` 番目から `count` 件のファイルの、RAW と JPEG の組の相手のうち、その範囲の外にあるものの番号
 * （小さい順。重複なし）。組のコピー先は組の基準の日時で決まるので、片方の撮影情報を読んだら、範囲の外にある
 * 相手のコピー先の見込みも作り直す。
 */
export function pairPartnersOutside(files: readonly ImportSourceFile[], start: number, count: number): number[] {
  const end = Math.min(files.length, start + count);
  const out = new Set<number>();
  for (let i = Math.max(0, start); i < end; i++) {
    const pair = files[i]?.pair ?? null;
    if (pair !== null && (pair < start || pair >= end) && pair >= 0 && pair < files.length) out.add(pair);
  }
  return [...out].sort((x, y) => x - y);
}

// ---------------------------------------------------------------------------
// 表示の文
// ---------------------------------------------------------------------------

const n = (v: number) => v.toLocaleString("ja-JP");

/** 下の帯の文（「412 / 530 件を取り込みます（写真 518・動画 12）」）。 */
export function describeReview(c: ReviewCounts): string {
  const kinds = c.videos > 0 ? `写真 ${n(c.photos)}・動画 ${n(c.videos)}` : `写真 ${n(c.photos)}`;
  return `${n(c.willImport)} / ${n(c.total)} 件を取り込みます（${kinds}）`;
}

/**
 * 下の帯の、取り込み済みの見込みについての注記（選んでいるものに見込みがなければ ""）。重複を取り込まない設定なら
 * 取り込みのときに照合して同じなら取り込まないこと、取り込む設定なら別の写真として登録されることを知らせる。
 */
export function describeImported(c: ReviewCounts, skipDuplicates: boolean): string {
  if (c.selectedImported === 0) return "";
  return skipDuplicates
    ? `取り込み済みの見込みの ${n(c.selectedImported)} 件は数に入れていません（取り込みのときに照合して、同じなら取り込みません）`
    : `取り込み済みの見込みの ${n(c.selectedImported)} 件も取り込みます（設定により、別の写真として登録します）`;
}

/** 一覧についての注意（切り詰めた・読めないものがあった・まとめたフォルダ）。なければ空。 */
export function reviewNotes(scan: ImportSourceScan, requested: number): string[] {
  const notes: string[] = [];
  if (scan.truncated) {
    notes.push(
      `取り込めるファイルが ${n(scan.total)} 件あり、多すぎるため先頭の ${n(scan.listed)} 件だけを表示しています。この場合は選んで取り込めません（フォルダの全体を取り込みます）。サブフォルダを選び直してください。`,
    );
  }
  if (scan.unreadable > 0) {
    notes.push(`読めなかったフォルダ・ファイルが ${n(scan.unreadable)} 件あります（取り込みの結果で確かめられます）`);
  }
  if (requested > scan.roots.length) {
    notes.push("別のフォルダの中にあるフォルダ・同じフォルダは、1 つにまとめました");
  }
  return notes;
}

/** 露出の表示（"1/250　f/4　ISO 200　35mm"。分かるものだけ）。 */
export function exposureText(d: ImportSourceDetail | undefined): string {
  if (!d) return "";
  const parts: string[] = [];
  if (d.shutter_s !== null && d.shutter_s > 0) {
    parts.push(d.shutter_s >= 1 ? `${Number(d.shutter_s.toFixed(1))}秒` : `1/${Math.round(1 / d.shutter_s)}`);
  }
  if (d.aperture !== null && d.aperture > 0) parts.push(`f/${Number(d.aperture.toFixed(1))}`);
  if (d.iso !== null) parts.push(`ISO ${d.iso}`);
  if (d.focal_mm !== null && d.focal_mm > 0) parts.push(`${Math.round(d.focal_mm)}mm`);
  return parts.join("　");
}

/** 撮影日時の表示（"2026-11-21 10:42:07"）。 */
export function whenText(d: ImportSourceDetail | undefined): string {
  if (!d?.when) return "";
  return d.when.slice(0, 19).replace("T", " ");
}
