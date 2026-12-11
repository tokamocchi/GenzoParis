import { describe, expect, it } from "vitest";

import {
  anchoredOffset,
  CELL_FOOTER,
  cellText,
  clampRangeTarget,
  clampVirtual,
  firstVisibleIndex,
  GRID_GAP,
  gridLayout,
  isFastScroll,
  isFullyVisible,
  isScaled,
  MAX_CELL_WIDTH,
  MAX_RANGE,
  MAX_SCROLL_PX,
  navigate,
  pageRows,
  revealOffset,
  rowTop,
  toPhysical,
  toVirtual,
  wheelCellSize,
  wheelPixels,
} from "./gridMath";

describe("セルに出す文字の量", () => {
  it("セルの大きさの目安で決める（境目は 112 と 140）", () => {
    expect(cellText(104)).toEqual({ name: false, wide: false });
    expect(cellText(112)).toEqual({ name: true, wide: false });
    expect(cellText(136)).toEqual({ name: true, wide: false });
    expect(cellText(144)).toEqual({ name: true, wide: true });
  });

  it("ウィンドウを広げていっても、ファイル名が出たり消えたりしない", () => {
    // 目安が 136 のとき、実際の幅は列が増えるたびに 136 まで戻る（140 をまたぐ）。文字の量は目安だけで決まる。
    const widths = new Set<number>();
    for (let w = 600; w <= 2600; w++) widths.add(gridLayout(w, 100, 136).cellWidth);
    expect(Math.min(...widths)).toBeLessThan(140);
    expect(Math.max(...widths)).toBeGreaterThanOrEqual(140);
    expect(cellText(136).name).toBe(true);
  });
});

describe("配置", () => {
  it("幅とセルの大きさから列の数とセルの幅を決める", () => {
    // 幅 900・目安 160: 列は floor((900 - 6) / 166) = 5、セルの幅は floor(894 / 5) - 6 = 172。
    const l = gridLayout(900, 12, 160);
    expect(l.cols).toBe(5);
    expect(l.cellWidth).toBe(172);
    // サムネイルの枠は 3:2（172 / 1.5 = 114.67 → 115）。
    expect(l.cellHeight).toBe(115 + CELL_FOOTER);
    expect(l.rowHeight).toBe(115 + CELL_FOOTER + GRID_GAP);
    expect(l.rows).toBe(3);
    expect(l.contentHeight).toBe(GRID_GAP + 3 * l.rowHeight);
    expect(l.scrollHeight).toBe(l.contentHeight);
    expect(isScaled(l)).toBe(false);
    // セルの全体の幅が表示の幅に収まる。余り（900 - (6 + 5 × 178) = 4）は左右に分ける。
    expect(l.cols * (l.cellWidth + GRID_GAP) + GRID_GAP).toBeLessThanOrEqual(900);
    expect(l.insetLeft).toBe(GRID_GAP + 2);
  });

  it("幅に合わせて広げても、セルの幅はサムネイルの長辺（320）までにし、余りを左右に分ける", () => {
    // 幅 645・目安 320: 列は 1。広げると floor(639 / 1) - 6 = 633 になるが、320 に抑える。
    const l = gridLayout(645, 10, 320);
    expect(l.cols).toBe(1);
    expect(l.cellWidth).toBe(MAX_CELL_WIDTH);
    // 余り 645 - (6 + 326) = 313 の半分（156）を左に足す。
    expect(l.insetLeft).toBe(GRID_GAP + 156);
    expect(l.insetLeft + l.cols * (l.cellWidth + GRID_GAP)).toBeLessThanOrEqual(645);
    // 目安が小さければ、上限までは広げる（幅 300・目安 96: 列は 2、セルの幅は floor(294 / 2) - 6 = 141）。
    expect(gridLayout(300, 10, 96).cellWidth).toBe(141);
  });

  it("狭くても 1 列、件数が 0 なら行も 0", () => {
    const l = gridLayout(50, 0, 160);
    expect(l.cols).toBe(1);
    expect(l.rows).toBe(0);
    expect(l.contentHeight).toBe(0);
  });

  it("50 万件ではスクロールの領域の高さを上限までに抑える", () => {
    const l = gridLayout(900, 500_000, 320);
    // 列 2・セルの幅 320（上限）・行の高さ 213（320 / 1.5）+ 22 + 6 = 241: 25 万行 × 241 + 6 = 6,025 万 6 px。
    expect(l.cols).toBe(2);
    expect(l.rowHeight).toBe(241);
    expect(l.contentHeight).toBe(60_250_006);
    expect(l.scrollHeight).toBe(MAX_SCROLL_PX);
    expect(isScaled(l)).toBe(true);
  });
});

describe("スクロールの位置の対応", () => {
  it("上限に収まるときは物理と仮想が同じ", () => {
    const l = gridLayout(900, 100, 160);
    expect(toVirtual(1234, l, 600)).toBe(1234);
    expect(toPhysical(1234, l, 600)).toBe(1234);
  });

  it("縮めているときは比例させ、端と端が対応する", () => {
    const l = gridLayout(900, 500_000, 320);
    const view = 800;
    const maxPhys = l.scrollHeight - view;
    const maxVirt = l.contentHeight - view;
    expect(toVirtual(0, l, view)).toBe(0);
    expect(toVirtual(maxPhys, l, view)).toBeCloseTo(maxVirt, 3);
    expect(toPhysical(maxVirt, l, view)).toBeCloseTo(maxPhys, 3);
    const v = 50_000_000;
    expect(toVirtual(toPhysical(v, l, view), l, view)).toBeCloseTo(v, 3);
    // 範囲の外は端に収める。
    expect(toPhysical(-5, l, view)).toBe(0);
    expect(clampVirtual(1e12, l, view)).toBe(maxVirt);
    expect(clampVirtual(Number.NaN, l, view)).toBe(0);
  });
});

describe("見えるようにする位置", () => {
  const l = gridLayout(900, 100, 160); // 5 列・行の高さ 143・セルの高さ 137
  const view = 500;

  it("見えていれば動かさず、上・下にはみ出していれば最小だけ動かす", () => {
    expect(revealOffset(0, l, view, 0)).toBeNull();
    // 行 5 の上端は 6 + 5 × 143 = 721。下端 858 ＋余白 6 が表示の下端に来るように 864 - 500。
    expect(revealOffset(25, l, view, 0)).toBe(364);
    // 上にはみ出していれば、上端の余白から見せる。
    expect(revealOffset(0, l, view, 300)).toBe(0);
    expect(revealOffset(10, l, view, 900)).toBe(rowTop(l, 2) - GRID_GAP);
  });

  it("真ん中に置く", () => {
    const v = revealOffset(50, l, view, 0, true);
    // 行 10 の上端 1436 から (500 - 137) / 2 = 181.5 上。
    expect(v).toBe(1436 - 181.5);
  });

  it("全体が見えているかを判定する", () => {
    expect(isFullyVisible(l, 0, 0, view)).toBe(true);
    expect(isFullyVisible(l, 15, 0, view)).toBe(false); // 行 3 は 435〜572
    expect(isFullyVisible(l, 15, 100, view)).toBe(true);
  });

  it("表示の上端にかかっている行の先頭", () => {
    expect(firstVisibleIndex(l, 0, 100)).toBe(0);
    // 行 0 の下端は 143。仮想 142 ではまだ行 0 が見える。
    expect(firstVisibleIndex(l, 142, 100)).toBe(0);
    expect(firstVisibleIndex(l, 143, 100)).toBe(5);
    expect(firstVisibleIndex(l, 1e9, 100)).toBe(95);
    expect(firstVisibleIndex(gridLayout(900, 0, 160), 0, 0)).toBeNull();
  });

  it("配置が変わっても、目印のセルを表示の中の同じあたりに置く", () => {
    const small = gridLayout(900, 1000, 160); // 5 列・行の高さ 143
    const large = gridLayout(900, 1000, 320); // 2 列・行の高さ 241・セルの高さ 235
    // セル 50（行 10。上端 1436）が表示の上から 106 の位置にある。
    const v = 1330;
    const next = anchoredOffset(small, large, v, 600, 50);
    // 大きいセルでは行 25（上端 6 + 25 × 241 = 6031）。セルの高さ 235 が収まる範囲で、上から 106 に置く。
    expect(next).toBe(6031 - 106);
    // 表示に収まらない位置にあったときは、セルの全体（下の余白 6 まで）が見えるようにずらす。
    expect(anchoredOffset(small, large, 1436 - 500, 600, 50)).toBe(6031 - (600 - 235 - 6));
  });
});

describe("キーボードの移動", () => {
  it("←→ は 1 件、↑↓ は列の数だけ動く", () => {
    expect(navigate("ArrowRight", 3, 20, 5, 2)).toBe(4);
    expect(navigate("ArrowLeft", 0, 20, 5, 2)).toBeNull();
    expect(navigate("ArrowDown", 3, 20, 5, 2)).toBe(8);
    expect(navigate("ArrowUp", 8, 20, 5, 2)).toBe(3);
    expect(navigate("ArrowUp", 3, 20, 5, 2)).toBeNull();
  });

  it("↓ で真下にセルがない短い最後の行には、最後のセルへ移る", () => {
    // 22 件・5 列: 最後の行は 20〜21。
    expect(navigate("ArrowDown", 18, 22, 5, 2)).toBe(21);
    expect(navigate("ArrowDown", 21, 22, 5, 2)).toBeNull();
  });

  it("Home・End・PageUp・PageDown", () => {
    expect(navigate("Home", 13, 20, 5, 2)).toBe(0);
    expect(navigate("End", 3, 20, 5, 2)).toBe(19);
    expect(navigate("PageDown", 3, 100, 5, 2)).toBe(13);
    expect(navigate("PageDown", 93, 100, 5, 2)).toBe(99);
    expect(navigate("PageUp", 13, 100, 5, 2)).toBe(3);
    expect(navigate("PageUp", 3, 100, 5, 2)).toBe(0);
  });

  it("選択がなければ先頭（End は最後）を選び、件数が 0 なら動かない", () => {
    expect(navigate("ArrowRight", null, 20, 5, 2)).toBe(0);
    expect(navigate("End", null, 20, 5, 2)).toBe(19);
    expect(navigate("ArrowRight", 99, 20, 5, 2)).toBe(0);
    expect(navigate("ArrowRight", null, 0, 5, 2)).toBeNull();
  });

  it("Shift で広げる範囲は、アンカーから 10,000 件までに収める", () => {
    expect(MAX_RANGE).toBe(10_000);
    // 下へ: アンカー 0 から End（499,999）は 9,999 まで（0〜9,999 の 10,000 件）。
    expect(clampRangeTarget(0, 499_999)).toBe(9_999);
    expect(clampRangeTarget(0, 9_999)).toBe(9_999);
    // 上へ: アンカー 20,000 から Home（0）は 10,001 まで（10,001〜20,000 の 10,000 件）。
    expect(clampRangeTarget(20_000, 0)).toBe(10_001);
    expect(clampRangeTarget(20_000, 15_000)).toBe(15_000);
    // アンカーがなければそのまま。
    expect(clampRangeTarget(null, 499_999)).toBe(499_999);
    expect(clampRangeTarget(5, 5)).toBe(5);
  });

  it("1 画面の行の数は 1 以上", () => {
    const l = gridLayout(900, 100, 160);
    expect(pageRows(l, 650)).toBe(4);
    expect(pageRows(l, 10)).toBe(1);
  });
});

describe("Ctrl ＋ホイールでのサムネイルの大きさ", () => {
  it("上へ回すと大きく、下へ回すと小さくする", () => {
    expect(wheelCellSize(160, 0, -60)).toEqual({ size: 176, rest: 0 });
    expect(wheelCellSize(160, 0, 120)).toEqual({ size: 128, rest: 0 });
  });

  it("細かい量はためてから変える", () => {
    const a = wheelCellSize(160, 0, -25);
    expect(a).toEqual({ size: 160, rest: -25 });
    const b = wheelCellSize(a.size, a.rest, -25);
    expect(b).toEqual({ size: 160, rest: -50 });
    expect(wheelCellSize(b.size, b.rest, -25)).toEqual({ size: 176, rest: -15 });
  });

  it("端を越えない（たまった量は捨てる）", () => {
    expect(wheelCellSize(312, 0, -600)).toEqual({ size: 320, rest: 0 });
    expect(wheelCellSize(96, 0, 100)).toEqual({ size: 96, rest: 0 });
  });
});

describe("ホイール・速いスクロール", () => {
  it("ホイールの量を px にする", () => {
    expect(wheelPixels(100, 0, 600)).toBe(100);
    expect(wheelPixels(3, 1, 600)).toBe(120);
    expect(wheelPixels(1, 2, 600)).toBe(600);
  });

  it("表示の高さを 80 ms より短い間に動いたら速い", () => {
    expect(isFastScroll(600, 16, 600)).toBe(true);
    expect(isFastScroll(100, 16, 600)).toBe(false);
    expect(isFastScroll(600, 100, 600)).toBe(false);
    expect(isFastScroll(600, 0, 0)).toBe(false);
  });
});
