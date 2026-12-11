// グリッドの配置・スクロールの位置の対応・キーボードの移動先の計算（LIB-01。DOM を使わない純粋な計算）。
//
// - 行の高さは一定（セルは横長（3:2。THUMB_ASPECT）のサムネイルの枠＋下の帯。横位置の写真が枠いっぱいに出る。
//   縦位置の写真は枠の高さに合わせて出すので、同じ行の写真の高さがそろう）。列の数は幅に合わせ、セルを幅いっぱいに広げる。
//   ただし、セルの幅はサムネイル（L0）の長辺（320 px）までにする（DPR 1 でサムネイルを拡大して粗く見せない。
//   余った幅は左右に分ける）。DPR 2 などの高い画素密度では、セルの幅が 160 px を超えると L0 を拡大して
//   表示する（L0 の大きさの限界。標準プレビュー（L1。長辺 2560）は、なければ作る処理を予約するため、
//   グリッドの全部のセルには使わない）。
// - 50 万件のカタログでは、内容の高さがブラウザの要素の高さの上限（Chromium・WebKit の LayoutUnit で
//   約 3,355 万 px）を超えうる（例: 幅 900 px・セルの大きさ 320 なら列が 2・行の高さが 241 px で、
//   25 万行 × 241 px = 6,025 万 px）。そこで、スクロールの
//   領域の高さを MAX_SCROLL_PX までに抑え、スクロールの位置（物理）と内容の位置（仮想）を比例させて
//   対応させる。上限に収まるときは物理と仮想は同じ（ふつうのスクロール）。
// - 描く行の範囲は @tanstack/react-virtual が内容の位置（仮想）から求める。react-virtual はスクロールの位置を
//   要素の scrollTop から読み、scrollTo で書くため、この対応は Grid の ScrollMapper（scrollMapper.ts）が
//   その間に入って行う（react-virtual の observeElementOffset・scrollToFn を差し替える）。
// - タイムライン（ORG-01）: 撮影日の見出し・イベントの見出しの行を、セルの行の間に入れる（withTimeline。
//   GridLayout の timeline に行の表を持つ）。行の上端は表（Float64Array）で引き、位置 → 行はまとまりの二分探索
//   （まとまりの数の対数）、内容の位置 → 行は上端の二分探索（行の数の対数）で求める。表を作る手間は行の数に
//   比例する（50 万件・5 列でも 10 万行ほど）。見出しの行の高さは一定（DAY_HEADER_HEIGHT・EVENT_HEADER_HEIGHT）。

import type { TimelineGroup } from "../api/types";

/** セルの間と外側の余白（px。仮置き）。 */
export const GRID_GAP = 6;

/** サムネイルの枠の形（幅 ÷ 高さ。横位置の 3:2 の写真が枠いっぱいに出る）。 */
export const THUMB_ASPECT = 3 / 2;

/** セルの下の帯（評価・フラグなど）の高さ（px。仮置き）。 */
export const CELL_FOOTER = 22;

/**
 * スクロールの領域の高さの上限（px。仮置き）。Chromium・WebKit の要素の高さの上限（約 3,355 万 px）より
 * 十分小さくする。
 */
export const MAX_SCROLL_PX = 8_000_000;

/** セルの大きさ（サムネイルの枠の幅の目安。px）の範囲と既定値（仮置き。サムネイルは長辺 320）。 */
export const CELL_SIZE = { min: 96, max: 320, default: 160, step: 8 } as const;

/** セルの帯にファイル名を出す、セルの大きさの目安の下限（px。仮置き。長い名前は「…」で省く）。 */
export const NAME_CELL = 112;

/** セルの印を言葉で書く（「仮想コピー」「RAW+JPEG」など）、セルの大きさの目安の下限（px。仮置き）。 */
export const WIDE_CELL = 140;

/**
 * セルに出す文字の量（ファイル名を出すか・印を言葉で書くか）。**セルの大きさの目安**（スライダーの値）で
 * 決める。実際のセルの幅（[`gridLayout`] の cellWidth）は、ウィンドウを広げて列が増えるたびに目安まで戻るので、
 * 幅で決めると、広げていく途中でファイル名が出たり消えたりする（目安が境目より小さいとき）。
 */
export function cellText(targetSize: number): { name: boolean; wide: boolean } {
  return { name: targetSize >= NAME_CELL, wide: targetSize >= WIDE_CELL };
}

/**
 * 幅に合わせて広げるときの、セルの幅の上限（px）。サムネイル（L0）の長辺（genzo-media の cache.rs の
 * `CacheSpec::L0_THUMBNAIL`）と同じ。
 */
export const MAX_CELL_WIDTH = 320;

export interface GridLayout {
  /** 列の数（1 以上）。 */
  cols: number;
  /** 行の数。 */
  rows: number;
  /** セルの幅（px）。 */
  cellWidth: number;
  /** 行の左端から先頭のセルまでの余白（px。セルの幅を抑えて余った幅の半分を足す）。 */
  insetLeft: number;
  /** セルの高さ（px。サムネイルの枠＋下の帯）。 */
  cellHeight: number;
  /** 行の間隔（セルの高さ＋余白。px）。 */
  rowHeight: number;
  /** 内容の高さ（仮想。px）。 */
  contentHeight: number;
  /** スクロールの領域の高さ（物理。px。MAX_SCROLL_PX まで）。 */
  scrollHeight: number;
  /** タイムライン（ORG-01）の行の表（見出しの行を含む。なければふつうのグリッド）。rows はこの表の行の数。 */
  timeline?: TimelineRows;
}

/** タイムラインの日付の見出しの行の高さ（px。仮置き）。 */
export const DAY_HEADER_HEIGHT = 36;

/** タイムラインのイベントの見出しの行の高さ（px。仮置き）。 */
export const EVENT_HEADER_HEIGHT = 24;

/** タイムラインの行の種類。 */
export const ROW_CELLS = 0;
export const ROW_DAY = 1;
export const ROW_EVENT = 2;

/** タイムラインの行の表（withTimeline）。 */
export interface TimelineRows {
  /** まとまり（件数に合わせて整えたもの。連続し、数の合計は件数）。 */
  groups: TimelineGroup[];
  /** 日付の見出しを出すまとまりか。 */
  dayStart: Uint8Array;
  /** イベントの見出しを出すまとまりか（同じ日にまとまりが 2 つ以上あるとき）。 */
  eventHeader: Uint8Array;
  /** まとまりの属する日の、最初のまとまり（日付の見出しの行のあるもの）。 */
  dayGroup: Int32Array;
  /** まとまりの最初の行（見出しを含む）。 */
  groupFirstRow: Int32Array;
  /** まとまりの最初のセルの行。 */
  groupFirstCellRow: Int32Array;
  /** 行の数。 */
  count: number;
  /** 行の上端（仮想。px）。長さは行の数 + 1（最後は内容の高さ）。 */
  top: Float64Array;
  /** 行の種類（ROW_CELLS・ROW_DAY・ROW_EVENT）。 */
  kind: Uint8Array;
  /** 行のまとまり。 */
  group: Int32Array;
}

/** 幅と件数とセルの大きさの目安から配置を決める。 */
export function gridLayout(width: number, count: number, targetSize: number): GridLayout {
  const w = Math.max(0, Math.floor(width));
  const size = Math.max(1, targetSize);
  const cols = Math.max(1, Math.floor((w - GRID_GAP) / (size + GRID_GAP)));
  const cellWidth = Math.max(16, Math.min(MAX_CELL_WIDTH, Math.floor((w - GRID_GAP) / cols) - GRID_GAP));
  const used = GRID_GAP + cols * (cellWidth + GRID_GAP);
  const insetLeft = GRID_GAP + Math.max(0, Math.floor((w - used) / 2));
  const cellHeight = Math.round(cellWidth / THUMB_ASPECT) + CELL_FOOTER;
  const rowHeight = cellHeight + GRID_GAP;
  const rows = count > 0 ? Math.ceil(count / cols) : 0;
  const contentHeight = rows > 0 ? GRID_GAP + rows * rowHeight : 0;
  return {
    cols,
    rows,
    cellWidth,
    insetLeft,
    cellHeight,
    rowHeight,
    contentHeight,
    scrollHeight: Math.min(contentHeight, MAX_SCROLL_PX),
  };
}

/**
 * タイムラインの行の表を作り、配置に入れる（ORG-01）。まとまりは件数 `count` に合わせて整える（古い世代の
 * まとまりが届いている間も、件数の分だけ並べる。足りない分は見出しのないまとまりにする）。
 */
export function withTimeline(base: GridLayout, source: readonly TimelineGroup[], count: number): GridLayout {
  const groups: TimelineGroup[] = [];
  let covered = 0;
  for (const g of source) {
    if (covered >= count) break;
    const n = Math.min(g.count, count - covered);
    if (n <= 0) continue;
    groups.push(g.start === covered && n === g.count ? g : { ...g, start: covered, count: n });
    covered += n;
  }
  if (covered < count) {
    groups.push({
      start: covered,
      count: count - covered,
      day: null,
      new_day: false,
      first: null,
      last: null,
      photos: 0,
      videos: 0,
    });
  }
  const n = groups.length;
  const dayStart = new Uint8Array(n);
  const eventHeader = new Uint8Array(n);
  const dayGroup = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const g = groups[i];
    const prev = i > 0 ? groups[i - 1] : null;
    const starts = g.day === null ? prev === null || prev.day !== null : g.new_day || prev === null;
    dayStart[i] = starts ? 1 : 0;
    dayGroup[i] = starts ? i : dayGroup[i - 1];
  }
  // 同じ日（日付の見出しから次の見出しまで）にまとまりが 2 つ以上あれば、イベントの見出しを出す。
  for (let i = 0; i < n; ) {
    let j = i + 1;
    while (j < n && !dayStart[j]) j++;
    if (j - i >= 2 && groups[i].day !== null) eventHeader.fill(1, i, j);
    i = j;
  }
  const cols = Math.max(1, base.cols);
  let rows = 0;
  for (let i = 0; i < n; i++) rows += dayStart[i] + eventHeader[i] + Math.ceil(groups[i].count / cols);
  const top = new Float64Array(rows + 1);
  const kind = new Uint8Array(rows);
  const group = new Int32Array(rows);
  const groupFirstRow = new Int32Array(n);
  const groupFirstCellRow = new Int32Array(n);
  let r = 0;
  let y = GRID_GAP;
  const push = (k: number, g: number, h: number) => {
    top[r] = y;
    kind[r] = k;
    group[r] = g;
    y += h;
    r++;
  };
  for (let i = 0; i < n; i++) {
    groupFirstRow[i] = r;
    if (dayStart[i]) push(ROW_DAY, i, DAY_HEADER_HEIGHT);
    if (eventHeader[i]) push(ROW_EVENT, i, EVENT_HEADER_HEIGHT);
    groupFirstCellRow[i] = r;
    const cellRows = Math.ceil(groups[i].count / cols);
    for (let k = 0; k < cellRows; k++) push(ROW_CELLS, i, base.rowHeight);
  }
  top[rows] = rows > 0 ? y : 0;
  const contentHeight = top[rows];
  return {
    ...base,
    rows,
    contentHeight,
    scrollHeight: Math.min(contentHeight, MAX_SCROLL_PX),
    timeline: {
      groups,
      dayStart,
      eventHeader,
      dayGroup,
      groupFirstRow,
      groupFirstCellRow,
      count: rows,
      top,
      kind,
      group,
    },
  };
}

/** 行の上端（仮想。px）。 */
export function rowTop(layout: GridLayout, row: number): number {
  const tl = layout.timeline;
  if (tl) return tl.top[Math.max(0, Math.min(row, tl.count))];
  return GRID_GAP + row * layout.rowHeight;
}

/** 行の高さ（次の行の上端まで。セルの行は行の間隔、見出しの行は見出しの高さ）。 */
export function rowSize(layout: GridLayout, row: number): number {
  const tl = layout.timeline;
  if (tl) return row >= 0 && row < tl.count ? tl.top[row + 1] - tl.top[row] : layout.rowHeight;
  return layout.rowHeight;
}

/** 位置 `start` 以下で最後に始まるまとまり（二分探索）。 */
function groupAt(tl: TimelineRows, index: number): number {
  let lo = 0;
  let hi = tl.groups.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tl.groups[mid].start <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 位置 `index` のセルの行。 */
export function rowOfIndex(layout: GridLayout, index: number): number {
  const tl = layout.timeline;
  if (!tl) return Math.floor(index / layout.cols);
  if (tl.groups.length === 0) return 0;
  const g = groupAt(tl, Math.max(0, index));
  const within = Math.max(0, index - tl.groups[g].start);
  return tl.groupFirstCellRow[g] + Math.floor(within / Math.max(1, layout.cols));
}

/** 行のセルの範囲 [start, end)（見出しの行は null）。 */
export function rowCells(layout: GridLayout, row: number, count: number): { start: number; end: number } | null {
  const tl = layout.timeline;
  if (!tl) {
    const start = row * layout.cols;
    return { start, end: Math.min(count, start + layout.cols) };
  }
  if (row < 0 || row >= tl.count || tl.kind[row] !== ROW_CELLS) return null;
  const g = tl.group[row];
  const grp = tl.groups[g];
  const start = grp.start + (row - tl.groupFirstCellRow[g]) * Math.max(1, layout.cols);
  return { start, end: Math.min(grp.start + grp.count, start + layout.cols, count) };
}

/** 内容の位置（仮想）`y` にかかる行（上端が y 以下の最後の行。二分探索）。 */
export function rowAt(layout: GridLayout, y: number): number {
  const tl = layout.timeline;
  if (!tl) return Math.max(0, Math.min(layout.rows - 1, Math.floor((y - GRID_GAP) / layout.rowHeight)));
  if (tl.count === 0) return 0;
  let lo = 0;
  let hi = tl.count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tl.top[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** セルの行を見せるときの上端（タイムラインで、まとまりの最初のセルの行なら、その上の見出しも含める）。 */
function revealTop(layout: GridLayout, row: number): number {
  const tl = layout.timeline;
  if (tl && row >= 0 && row < tl.count) {
    const g = tl.group[row];
    if (tl.groupFirstCellRow[g] === row) return tl.top[tl.groupFirstRow[g]];
  }
  return rowTop(layout, row);
}

/** スクロールの位置を縮めているか（内容が上限を超える）。 */
export function isScaled(layout: GridLayout): boolean {
  return layout.contentHeight > layout.scrollHeight;
}

/** スクロールの位置（物理）→ 内容の位置（仮想）。 */
export function toVirtual(scrollTop: number, layout: GridLayout, viewHeight: number): number {
  if (!isScaled(layout)) return scrollTop;
  const maxPhys = layout.scrollHeight - viewHeight;
  const maxVirt = layout.contentHeight - viewHeight;
  if (maxPhys <= 0 || maxVirt <= 0) return 0;
  return (Math.min(Math.max(0, scrollTop), maxPhys) / maxPhys) * maxVirt;
}

/** 内容の位置（仮想）→ スクロールの位置（物理）。 */
export function toPhysical(virtual: number, layout: GridLayout, viewHeight: number): number {
  const maxVirt = maxVirtual(layout, viewHeight);
  const v = Math.min(Math.max(0, virtual), maxVirt);
  if (!isScaled(layout)) return v;
  const maxPhys = layout.scrollHeight - viewHeight;
  if (maxPhys <= 0 || maxVirt <= 0) return 0;
  return (v / maxVirt) * maxPhys;
}

/**
 * 位置 `index` のセルを見えるようにする内容の位置（仮想）。既に全体が見えていれば null。
 * `center` なら真ん中に置く（グリッドを開き直したときなど）。
 */
export function revealOffset(
  index: number,
  layout: GridLayout,
  viewHeight: number,
  virtual: number,
  center = false,
): number | null {
  if (layout.rows === 0 || index < 0) return null;
  const row = Math.min(layout.rows - 1, rowOfIndex(layout, index));
  const top = rowTop(layout, row);
  const bottom = top + layout.cellHeight;
  const clamp = (v: number) => clampVirtual(v, layout, viewHeight);
  if (center) {
    const target = clamp(top - (viewHeight - layout.cellHeight) / 2);
    return Math.abs(target - virtual) < 1 ? null : target;
  }
  const head = revealTop(layout, row);
  if (head - GRID_GAP < virtual) return clamp(head - GRID_GAP);
  if (bottom + GRID_GAP > virtual + viewHeight) {
    // 表示の高さよりセルが高いときは、上端を合わせる。
    if (layout.cellHeight + 2 * GRID_GAP > viewHeight) return clamp(top - GRID_GAP);
    return clamp(bottom + GRID_GAP - viewHeight);
  }
  return null;
}

/** 内容の位置（仮想）の上限。 */
export function maxVirtual(layout: GridLayout, viewHeight: number): number {
  return Math.max(0, layout.contentHeight - viewHeight);
}

/** 内容の位置（仮想）を範囲に収める。 */
export function clampVirtual(virtual: number, layout: GridLayout, viewHeight: number): number {
  const v = Number.isFinite(virtual) ? virtual : 0;
  return Math.min(maxVirtual(layout, viewHeight), Math.max(0, v));
}

/** 表示の上端にかかっている行の先頭のセルの位置（件数が 0 なら null）。 */
export function firstVisibleIndex(layout: GridLayout, virtual: number, count: number): number | null {
  if (layout.rows === 0 || count <= 0) return null;
  const tl = layout.timeline;
  if (tl) {
    // 上端にかかる行から、下端が表示に入っている最初のセルの行を探す。
    for (let r = rowAt(layout, Math.max(0, virtual)); r < tl.count; r++) {
      const cells = rowCells(layout, r, count);
      if (cells && cells.start < count && tl.top[r] + layout.cellHeight > virtual) return cells.start;
    }
    return count - 1;
  }
  const row = Math.floor((Math.max(0, virtual) - GRID_GAP + layout.rowHeight - layout.cellHeight) / layout.rowHeight);
  const r = Math.min(layout.rows - 1, Math.max(0, row));
  return Math.min(count - 1, r * layout.cols);
}

/** 位置 `index` のセルの全体が見えているか。 */
export function isFullyVisible(layout: GridLayout, index: number, virtual: number, viewHeight: number): boolean {
  if (layout.rows === 0 || index < 0) return false;
  const top = rowTop(layout, rowOfIndex(layout, index));
  return top >= virtual && top + layout.cellHeight <= virtual + viewHeight;
}

/**
 * 配置が変わったとき（幅・セルの大きさ）に、`anchor` のセルが表示の中の同じあたりに来る内容の位置（仮想）。
 * セルが大きくなって収まらなくなるときは、セルの全体（下の余白まで）が見えるようにずらす。
 */
export function anchoredOffset(
  prev: GridLayout,
  next: GridLayout,
  virtual: number,
  viewHeight: number,
  anchor: number,
): number {
  if (next.rows === 0 || anchor < 0) return 0;
  const oldTop = rowTop(prev, rowOfIndex(prev, anchor));
  const newTop = rowTop(next, Math.min(next.rows - 1, rowOfIndex(next, anchor)));
  const maxRel = Math.max(0, viewHeight - next.cellHeight - GRID_GAP);
  const rel = Math.min(maxRel, Math.max(0, oldTop - virtual));
  return clampVirtual(newTop - rel, next, viewHeight);
}

/** Ctrl / ⌘ ＋ホイールでサムネイルの大きさを 1 段変えるのに要るホイールの量（px。仮置き）。 */
export const CELL_SIZE_WHEEL_PX = 60;
/** Ctrl / ⌘ ＋ホイールの 1 段で変えるサムネイルの大きさ（px）。 */
export const CELL_SIZE_WHEEL_STEP = CELL_SIZE.step * 2;

/**
 * Ctrl / ⌘ ＋ホイールでのサムネイルの大きさ: たまった量 `rest` に `pixels` を足し、1 段ぶんたまるごとに大きさを
 * 変える（上へ回すと大きく、下へ回すと小さく。トラックパッドのピンチは細かい量が続けて届くので、ためてから変える）。
 * 端に当たったら、たまった量は捨てる（逆へ回したときにすぐ動くように）。
 */
export function wheelCellSize(size: number, rest: number, pixels: number): { size: number; rest: number } {
  const total = rest + pixels;
  const steps = Math.trunc(total / CELL_SIZE_WHEEL_PX);
  if (steps === 0) return { size, rest: total };
  const next = Math.min(CELL_SIZE.max, Math.max(CELL_SIZE.min, size - steps * CELL_SIZE_WHEEL_STEP));
  const clamped = next === CELL_SIZE.min || next === CELL_SIZE.max;
  return { size: next, rest: clamped ? 0 : total - steps * CELL_SIZE_WHEEL_PX };
}

/** ホイールの量（WheelEvent の deltaY・deltaMode）を px にする（行は 40 px・ページは表示の高さとみなす。仮置き）。 */
export function wheelPixels(deltaY: number, deltaMode: number, viewHeight: number): number {
  if (deltaMode === 1) return deltaY * 40;
  if (deltaMode === 2) return deltaY * Math.max(1, viewHeight);
  return deltaY;
}

/**
 * 速いスクロール（スクロールバーのつまみのドラッグなど）か。表示の高さを 80 ms より短い間に動いたら速いと
 * みなす（仮置き）。速い間は、検索結果のページとサムネイルを要求しない（通り過ぎるだけのセルの要求で、
 * 止まった先の表示が遅れないように。LIB-01 の読み込みの優先度）。
 */
export function isFastScroll(distance: number, elapsedMs: number, viewHeight: number): boolean {
  if (viewHeight <= 0 || distance <= 0) return false;
  return distance * 80 > viewHeight * Math.max(1, elapsedMs);
}

/**
 * Shift で広げる範囲の件数の上限（state/app.ts の selectIndex が範囲の id を集める上限と同じ 10,000 件）。
 */
export const MAX_RANGE = 10_000;

/**
 * Shift で範囲を広げるときの移り先を、アンカーから `max` 件の範囲に収める（範囲の端（操作の対象）が、
 * 選んだ id の中に入るように）。アンカーがなければそのまま。
 */
export function clampRangeTarget(anchor: number | null, target: number, max: number = MAX_RANGE): number {
  if (anchor === null || max < 1) return target;
  if (target > anchor) return Math.min(target, anchor + max - 1);
  return Math.max(target, anchor - max + 1);
}

/** 1 画面に収まる行の数（PageUp・PageDown の移動量。1 以上）。 */
export function pageRows(layout: GridLayout, viewHeight: number): number {
  return Math.max(1, Math.floor(viewHeight / layout.rowHeight));
}

/** グリッドのキーボードの移動。 */
export type NavKey =
  | "ArrowLeft"
  | "ArrowRight"
  | "ArrowUp"
  | "ArrowDown"
  | "Home"
  | "End"
  | "PageUp"
  | "PageDown";

/**
 * キーで移る先の位置（動かないなら null）。
 *
 * - ←→ は前後の 1 件、↑↓ は列の数だけ。↓ で次の行が短く、真下にセルがなければ最後のセルへ。
 * - 選択がない（`current` が null）ときは、End は最後、それ以外は先頭を選ぶ。
 */
export function navigate(
  key: NavKey,
  current: number | null,
  count: number,
  cols: number,
  pageSize: number,
): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  if (current === null || current < 0 || current > last) {
    return key === "End" ? last : 0;
  }
  const c = Math.max(1, cols);
  let next: number;
  switch (key) {
    case "ArrowLeft":
      next = Math.max(0, current - 1);
      break;
    case "ArrowRight":
      next = Math.min(last, current + 1);
      break;
    case "ArrowUp":
      next = current - c >= 0 ? current - c : current;
      break;
    case "ArrowDown":
      if (current + c <= last) next = current + c;
      else if (Math.floor(current / c) < Math.floor(last / c)) next = last;
      else next = current;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = last;
      break;
    case "PageUp":
      next = Math.max(0, current - Math.max(1, pageSize) * c);
      break;
    case "PageDown":
      next = Math.min(last, current + Math.max(1, pageSize) * c);
      break;
  }
  return next === current ? null : next;
}

/**
 * キーで移る先の位置（配置に合わせる。ふつうのグリッドは navigate と同じ）。タイムラインでは、↑↓・PageUp・
 * PageDown は見出しの行を飛ばしてセルの行を数え、同じ列（その行が短ければ行の最後のセル）に移る。
 */
export function navigateLayout(
  key: NavKey,
  current: number | null,
  count: number,
  layout: GridLayout,
  pageSize: number,
): number | null {
  const tl = layout.timeline;
  if (!tl || current === null || current < 0 || current >= count) {
    return navigate(key, current, count, layout.cols, pageSize);
  }
  const steps = key === "ArrowUp" || key === "ArrowDown" ? 1 : key === "PageUp" || key === "PageDown" ? Math.max(1, pageSize) : 0;
  if (steps === 0) return navigate(key, current, count, layout.cols, pageSize);
  const dir = key === "ArrowUp" || key === "PageUp" ? -1 : 1;
  const row = rowOfIndex(layout, current);
  const here = rowCells(layout, row, count);
  if (!here) return null;
  const col = current - here.start;
  let target: { start: number; end: number } | null = null;
  let moved = 0;
  for (let r = row + dir; r >= 0 && r < tl.count && moved < steps; r += dir) {
    const cells = rowCells(layout, r, count);
    if (!cells || cells.end <= cells.start) continue;
    target = cells;
    moved++;
  }
  if (!target) return null;
  const next = Math.min(target.start + col, target.end - 1);
  return next === current ? null : next;
}
