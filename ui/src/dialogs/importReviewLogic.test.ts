import { describe, expect, it } from "vitest";

import type { ImportSourceDetail, ImportSourceFile } from "../api/types";
import {
  DETAIL_CHUNK,
  NO_BURSTS,
  NO_FILTER,
  type ReviewData,
  burstExtras,
  burstIndex,
  checkState,
  dayCounts,
  dayLabel,
  describeImported,
  describeReview,
  destinationFolderOf,
  destinationBreakdown,
  exposureText,
  featureChunkStep,
  flattenTree,
  importsAlone,
  folderRequests,
  isUnder,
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
  sourceKey,
  sourceTree,
  statusCounts,
  visibleItems,
  whenOf,
  withBursts,
} from "./importReviewLogic";

function file(index: number, rel_path: string, over: Partial<ImportSourceFile> = {}): ImportSourceFile {
  return {
    index,
    rel_path,
    name: rel_path.split("/").pop() ?? rel_path,
    kind: "photo",
    size: 1000,
    modified: null,
    source: 0,
    pair: null,
    ...over,
  };
}

function detail(index: number, when: string | null, over: Partial<ImportSourceDetail> = {}): ImportSourceDetail {
  return {
    index,
    when,
    by_file_time: false,
    camera: null,
    lens: null,
    iso: null,
    aperture: null,
    shutter_s: null,
    focal_mm: null,
    width: null,
    height: null,
    duration_s: null,
    imported: false,
    error: null,
    ...over,
  };
}

// 取り込み元 0（カード）: RAW と JPEG の組、別の日の JPEG、動画。取り込み元 1: 1 枚。
const FILES: ImportSourceFile[] = [
  file(0, "DCIM/100/DSC1.ARW", { pair: 1, size: 3000 }),
  file(1, "DCIM/100/DSC1.JPG", { pair: 0, size: 500 }),
  file(2, "DCIM/100/DSC2.JPG", { size: 400 }),
  file(3, "DCIM/101/DSC3.JPG", { size: 300 }),
  file(4, "CLIP/C0001.MP4", { kind: "video", size: 9000 }),
  file(5, "X.JPG", { source: 1, size: 200 }),
];
const DETAILS: (ImportSourceDetail | undefined)[] = [
  detail(0, "2026-11-21T10:00:00"),
  detail(1, "2026-11-21T10:00:00"),
  detail(2, "2026-11-22T09:00:00", { imported: true }),
  detail(3, "2026-11-21T08:00:00"),
  undefined,
  detail(5, "2026-11-20T12:00:00"),
];
const FOLDERS: (string | undefined)[] = [
  "2026/2026-11-21",
  "2026/2026-11-21",
  "2026/2026-11-22",
  "2026/2026-11-21",
  undefined,
  "2026/2026-11-20",
];
const DATA: ReviewData = { files: FILES, details: DETAILS, folders: FOLDERS };
const ALL = selectEverything(FILES);

describe("並べる単位と選択", () => {
  it("RAW と JPEG の組は、まとめる設定のときだけ 1 つにする（代表は RAW）", () => {
    expect(reviewItems(FILES, true).map((i) => i.members)).toEqual([[0, 1], [2], [3], [4], [5]]);
    expect(reviewItems(FILES, false).map((i) => i.members)).toEqual([[0], [1], [2], [3], [4], [5]]);
  });

  it("組の RAW の側は、拡張子の一覧ではなく「JPEG でないほう」で見分ける（コアが決めた組に従う）", () => {
    const files = [
      file(0, "A/IMG_1.JPG", { pair: 1 }),
      file(1, "A/IMG_1.CR3", { pair: 0 }),
      file(2, "A/IMG_2.NEF", { pair: 3 }),
      file(3, "A/IMG_2.jpeg", { pair: 2 }),
    ];
    expect(reviewItems(files, true)).toEqual([
      { primary: 1, members: [1, 0] },
      { primary: 2, members: [2, 3] },
    ]);
  });

  it("組は、選ぶ・外すも一緒に行う", () => {
    const items = reviewItems(FILES, true);
    const off = setItems(ALL, [items[0]], false);
    expect([...off].sort()).toEqual([2, 3, 4, 5]);
    expect([...setItems(off, [items[0]], true)].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...setFiles(ALL, [4, 5], false)].sort()).toEqual([0, 1, 2, 3]);
  });

  it("組をまとめて並べるときは、片方だけを選んだ状態を両方にそろえる", () => {
    // JPEG（1）だけを外した状態・RAW（0）だけを外した状態は、どちらも両方を選んだ状態になる。
    expect([...mergePairSelection(FILES, new Set([0, 2]))].sort()).toEqual([0, 1, 2]);
    expect([...mergePairSelection(FILES, new Set([1, 5]))].sort()).toEqual([0, 1, 5]);
    // 両方を外している・両方を選んでいる・組でないファイルは、そのまま（同じ集合を返す）。
    const none = new Set([2, 3]);
    expect(mergePairSelection(FILES, none)).toBe(none);
    expect(mergePairSelection(FILES, ALL)).toBe(ALL);
  });
});

describe("絞り込みと並べ方", () => {
  const items = reviewItems(FILES, true);

  it("日時の順（詳細の日時。まだなら更新日時。分からないものは最後）", () => {
    const order = visibleItems(DATA, items, ALL, NO_FILTER, "time").map((i) => i.primary);
    expect(order).toEqual([5, 3, 0, 2, 4]);
    expect(visibleItems(DATA, items, ALL, NO_FILTER, "name").map((i) => i.primary)).toEqual([0, 2, 3, 4, 5]);
  });

  it("状態・種類・フォルダ・日付・コピー先で絞り込む", () => {
    const ids = (f: Partial<typeof NO_FILTER>, sel = ALL) =>
      visibleItems(DATA, items, sel, { ...NO_FILTER, ...f }, "name").map((i) => i.primary);
    expect(ids({ status: "imported" })).toEqual([2]);
    expect(ids({ status: "new" })).toEqual([0, 3, 4, 5]);
    expect(ids({ status: "excluded" }, setFiles(ALL, [3], false))).toEqual([3]);
    expect(ids({ kind: "video" })).toEqual([4]);
    expect(ids({ sourceKey: sourceKey(0, "DCIM") })).toEqual([0, 2, 3]);
    expect(ids({ sourceKey: sourceKey(0, "DCIM/101") })).toEqual([3]);
    expect(ids({ sourceKey: sourceKey(1, "") })).toEqual([5]);
    expect(ids({ day: "2026-11-21" })).toEqual([0, 3]);
    expect(ids({ destination: "2026" })).toEqual([0, 2, 3, 5]);
    expect(ids({ destination: "2026/2026-11-22" })).toEqual([2]);
  });

  it("フォルダの名前が前方一致するだけの別のフォルダは含めない", () => {
    expect(isUnder("DCIM/1000", "DCIM/100")).toBe(false);
    expect(isUnder("DCIM/100/sub", "DCIM/100")).toBe(true);
    expect(isUnder("DCIM", "")).toBe(true);
  });

  it("日付の見出しで区切って、1 段ごとの行にする", () => {
    const visible = visibleItems(DATA, items, ALL, NO_FILTER, "time");
    const rows = reviewRows(DATA, visible, 2, true);
    expect(rows.map((r) => (r.kind === "day" ? `# ${r.day}（${r.items.length}）` : r.items.map((i) => i.primary).join(",")))).toEqual([
      "# 2026-11-20（1）",
      "5",
      "# 2026-11-21（2）",
      "3,0",
      "# 2026-11-22（1）",
      "2",
      "# （1）",
      "4",
    ]);
    // 見出しなしなら、続けて並べる。段の最初の位置を持つ。
    const flat = reviewRows(DATA, visible, 2, false);
    expect(flat.map((r) => (r.kind === "items" ? r.start : -1))).toEqual([0, 2, 4]);
  });

  it("日時は詳細を優先し、日付の見出しに曜日を付ける", () => {
    expect(whenOf(FILES[0], DETAILS[0])).toBe("2026-11-21T10:00:00");
    expect(whenOf(FILES[4], undefined)).toBe("");
    expect(dayLabel("2026-11-21")).toBe("2026-11-21（土）");
    expect(dayLabel("")).toBe("日付不明");
  });
});

describe("数", () => {
  it("取り込む見込みは、選んでいる数から、重複を取り込まない設定なら取り込み済みの見込みを除く", () => {
    const c = reviewCounts(DATA, ALL, true);
    expect([c.total, c.photos, c.videos]).toEqual([6, 5, 1]);
    expect([c.selected, c.excluded, c.imported, c.selectedImported]).toEqual([6, 0, 1, 1]);
    expect(c.willImport).toBe(5);
    // 3000 + 500 + 300 + 9000 + 200（取り込み済みの見込みの 400 を除く）
    expect(c.bytes).toBe(13000);
    expect(c.detailed).toBe(5);
    const keep = reviewCounts(DATA, ALL, false);
    expect([keep.willImport, keep.bytes]).toEqual([6, 13400]);
    const some = reviewCounts(DATA, setFiles(ALL, [0, 1, 2], false), true);
    expect([some.selected, some.excluded, some.selectedImported, some.willImport, some.bytes]).toEqual([3, 3, 0, 3, 9500]);
  });

  it("状態ごとの数・撮影日ごとの数", () => {
    const sel = setFiles(ALL, [3], false);
    expect(statusCounts(DATA, sel)).toEqual({ all: 6, new: 5, imported: 1, excluded: 1 });
    expect(dayCounts(DATA, sel).map((d) => [d.day, d.selected, d.total])).toEqual([
      ["2026-11-20", 1, 1],
      ["2026-11-21", 2, 3],
      ["2026-11-22", 1, 1],
      ["", 1, 1],
    ]);
  });

  it("下の帯の文", () => {
    const skip = reviewCounts(DATA, ALL, true);
    expect(describeReview(skip)).toBe("5 / 6 件を取り込みます（写真 5・動画 1）");
    expect(describeImported(skip, true)).toBe(
      "取り込み済みの見込みの 1 件は数に入れていません（取り込みのときに照合して、同じなら取り込みません）",
    );
    const keep = reviewCounts(DATA, ALL, false);
    expect(describeReview(keep)).toBe("6 / 6 件を取り込みます（写真 5・動画 1）");
    expect(describeImported(keep, false)).toBe(
      "取り込み済みの見込みの 1 件も取り込みます（設定により、別の写真として登録します）",
    );
    // 取り込み済みの見込みを外していれば、注記は出さない。
    expect(describeImported(reviewCounts(DATA, setFiles(ALL, [2], false), true), true)).toBe("");
  });
});

describe("フォルダの木", () => {
  it("取り込み元の木: 下のフォルダの分を含めて「選んだ数 / 全体」を数える", () => {
    const sel = setFiles(ALL, [2, 3], false);
    const tops = sourceTree(["E:\\", "D:\\other"], FILES, sel);
    const rows = flattenTree(tops, new Set()).map((n) => `${"  ".repeat(n.depth)}${n.name} ${n.selected}/${n.total}`);
    expect(rows).toEqual([
      "E:\\ 3/5",
      "  CLIP 1/1",
      "  DCIM 2/4",
      "    100 2/3",
      "    101 0/1",
      "D:\\other 1/1",
    ]);
    const dcim = tops[0].children[1];
    expect(dcim.key).toBe(sourceKey(0, "DCIM"));
    expect(dcim.path).toBe("E:\\DCIM");
    expect(dcim.indexes).toEqual([0, 1, 2, 3]);
    expect([checkState(tops[0]), checkState(dcim.children[1]), checkState(tops[1])]).toEqual(["some", "none", "all"]);
    // 閉じた行の下は並べない。
    expect(flattenTree(tops, new Set([dcim.key])).map((n) => n.name)).toEqual(["E:\\", "CLIP", "DCIM", "D:\\other"]);
  });

  it("コピー先の木: 取り込む見込みのファイルを、フォルダの見込みごとに数える", () => {
    const existing = new Map([
      ["2026", true],
      ["2026/2026-11-21", false],
    ]);
    const b = destinationBreakdown(DATA, ALL, true, "/photos", existing);
    const rows = flattenTree([b.root], new Set()).map(
      (n) => `${"  ".repeat(n.depth)}${n.name} ${n.total}${n.exists === false ? " 新規" : ""}`,
    );
    // 取り込み済みの見込みの 1 件（11-22）は数えない。動画は撮影情報がまだなので、見込みがまだ。
    expect(rows).toEqual(["/photos 4", "  2026 4", "    2026-11-20 1", "    2026-11-21 3 新規"]);
    expect(b.pending).toBe(1);
    expect(b.estimated).toBe(0);
    // 撮影情報を読む前の仮の見込み（更新日時から）は、木に数えたうえで、仮の数として別に数える。
    const early: ReviewData = {
      ...DATA,
      folders: FILES.map(() => "2026/2026-11-21"),
      foldersEstimated: [true, true, false, true, true, false],
    };
    const e = destinationBreakdown(early, ALL, false, "/photos", new Map());
    expect([e.root.total, e.pending, e.estimated]).toEqual([6, 0, 4]);
    expect(b.folders).toEqual(["2026", "2026/2026-11-20", "2026/2026-11-21"]);
    expect(b.root.children[0].path).toBe("/photos/2026");
    // 重複も取り込む設定なら、取り込み済みの見込みも数える。
    const keep = destinationBreakdown(DATA, ALL, false, "/photos", existing);
    expect([keep.root.total, keep.pending]).toEqual([5, 1]);
    // 1 つのフォルダ（規則「1 つのフォルダ」）: コピー先そのものに入る。
    const single: ReviewData = { ...DATA, folders: FILES.map(() => "") };
    const s = destinationBreakdown(single, ALL, false, "/photos", new Map());
    expect([s.root.total, s.root.children.length, s.pending]).toEqual([6, 0, 0]);
  });

  it("割合", () => {
    expect([percent(96, 412), percent(204, 412), percent(112, 412)]).toEqual([23, 50, 27]);
    expect([percent(0, 0), percent(5, 4)]).toEqual([0, 100]);
  });
});

describe("名前の見込みの連番", () => {
  it("取り込み元の順、その中は日時の順に、組を 1 つと数える", () => {
    // 取り込み元 0: 3（11-21 08:00）→ 0・1 の組（11-21 10:00）→ 2（11-22）→ 4（日時不明は先頭: 仮の値 ""）。
    // 取り込み元 1: 5。
    expect(sequenceRank(DATA, ALL, false, 4)).toBe(0);
    expect(sequenceRank(DATA, ALL, false, 3)).toBe(1);
    expect(sequenceRank(DATA, ALL, false, 0)).toBe(2);
    expect(sequenceRank(DATA, ALL, false, 1)).toBe(2);
    expect(sequenceRank(DATA, ALL, false, 2)).toBe(3);
    expect(sequenceRank(DATA, ALL, false, 5)).toBe(4);
  });

  it("取り込まないもの（外したもの・重複のため取り込まない見込みのもの）は数えない", () => {
    expect(sequenceRank(DATA, setFiles(ALL, [3, 4], false), false, 0)).toBe(0);
    expect(sequenceRank(DATA, ALL, true, 5)).toBe(3);
  });

  it("組は、撮影日時の分かるファイルの日時で並べる（RAW で分からず JPEG で分かる組は、JPEG の日時）", () => {
    // RAW（0）は撮影日時が分からず更新日時（11-23）、JPEG（1）は 11-21 07:00: 組は 3（11-21 08:00）より前に並ぶ。
    const details = DETAILS.slice();
    details[0] = detail(0, "2026-11-23T09:00:00", { by_file_time: true });
    details[1] = detail(1, "2026-11-21T07:00:00");
    const data: ReviewData = { ...DATA, details };
    expect(sequenceRank(data, ALL, false, 0)).toBe(1);
    expect(sequenceRank(data, ALL, false, 1)).toBe(1);
    expect(sequenceRank(data, ALL, false, 3)).toBe(2);
    // どちらも分からなければ、主（RAW）の日時。
    details[1] = detail(1, "2026-11-21T07:00:00", { by_file_time: true });
    expect(sequenceRank({ ...DATA, details }, ALL, false, 3)).toBe(1);
    expect(sequenceRank({ ...DATA, details }, ALL, false, 0)).toBe(3);
  });

  it("組の相手を取り込まないときは、残るファイルだけで並べる（取り込みは選んだファイルだけで組を作る）", () => {
    // RAW（0）は更新日時（11-23）、JPEG（1）は撮影日時 11-21 07:00。JPEG を外すと、RAW は自分の日時で並ぶ。
    const details = DETAILS.slice();
    details[0] = detail(0, "2026-11-23T09:00:00", { by_file_time: true });
    details[1] = detail(1, "2026-11-21T07:00:00");
    const data: ReviewData = {
      ...DATA,
      details,
      foldersAlone: ["2026/2026-11-23", undefined, undefined, undefined, undefined, undefined],
    };
    const rawOnly = setFiles(ALL, [1], false);
    expect(sequenceRank(data, rawOnly, false, 0)).toBe(3);
    expect(sequenceRank(data, rawOnly, false, 3)).toBe(1);
    // コピー先のフォルダも、相手を取り込まないときは自分の日時のもの。
    expect(importsAlone(data, ALL, 0, false)).toBe(false);
    expect(importsAlone(data, rawOnly, 0, false)).toBe(true);
    expect(importsAlone(data, rawOnly, 2, false)).toBe(false);
    expect(destinationFolderOf(data, ALL, 0, false)).toBe("2026/2026-11-21");
    expect(destinationFolderOf(data, rawOnly, 0, false)).toBe("2026/2026-11-23");
    // コピー先での絞り込みも、同じ決め方のフォルダで行う（木の行を押したときに、その行のファイルが出る）。
    const shown = (sel: ReadonlySet<number>, destination: string) =>
      visibleItems(data, reviewItems(FILES, false), sel, { ...NO_FILTER, destination }, "name").map((i) => i.primary);
    expect(shown(rawOnly, "2026/2026-11-23")).toEqual([0]);
    expect(shown(rawOnly, "2026/2026-11-21")).toEqual([1, 3]);
    expect(shown(ALL, "2026/2026-11-23")).toEqual([]);
    expect(shown(ALL, "2026/2026-11-21")).toEqual([0, 1, 3]);
    const b = destinationBreakdown(data, rawOnly, false, "/photos", new Map());
    const rows = flattenTree([b.root], new Set()).map((n) => `${n.name} ${n.total}`);
    expect(rows).toEqual(["/photos 4", "2026 4", "2026-11-20 1", "2026-11-21 1", "2026-11-22 1", "2026-11-23 1"]);
  });
});

describe("取り込みの指定", () => {
  const scan = { scan_id: 7, roots: ["/card"], truncated: false };
  const one = FILES.filter((f) => f.source === 0);

  it("すべて選んでいれば、フォルダの全体を取り込む（何も足さない）", () => {
    expect(folderRequests(scan, one, selectEverything(one))).toEqual([{ folder: "/card", extra: {} }]);
  });

  it("取り込み元が 1 つなら、走査の番号と一覧の番号で渡す", () => {
    expect(folderRequests(scan, one, new Set([0, 1, 3]))).toEqual([
      { folder: "/card", extra: { only_scan: { scan_id: 7, indexes: [0, 1, 3] } } },
    ]);
    expect(folderRequests(scan, one, new Set())).toEqual([]);
  });

  it("取り込み元が複数なら、フォルダごとの相対パスで渡し、選んだものがないフォルダは除く", () => {
    const two = { scan_id: 7, roots: ["/card", "/other"], truncated: false };
    expect(folderRequests(two, FILES, new Set([3, 5]))).toEqual([
      { folder: "/card", extra: { only: ["DCIM/101/DSC3.JPG"] } },
      { folder: "/other", extra: { only: ["X.JPG"] } },
    ]);
    expect(folderRequests(two, FILES, new Set([3]))).toEqual([{ folder: "/card", extra: { only: ["DCIM/101/DSC3.JPG"] } }]);
  });

  it("一覧を切り詰めているときは選べない（フォルダの全体を取り込む）", () => {
    expect(folderRequests({ ...scan, truncated: true }, one, new Set([0]))).toEqual([{ folder: "/card", extra: {} }]);
  });
});

describe("詳細を読む順", () => {
  it("見えているまとまりを先に、なければ先頭から", () => {
    const total = DETAIL_CHUNK * 3;
    const details: (ImportSourceDetail | undefined)[] = new Array(total).fill(undefined);
    expect(nextDetailChunk(details, total, DETAIL_CHUNK * 2 + 5)).toBe(DETAIL_CHUNK * 2);
    for (let i = DETAIL_CHUNK * 2; i < total; i++) details[i] = detail(i, null);
    expect(nextDetailChunk(details, total, DETAIL_CHUNK * 2 + 5)).toBe(0);
    for (let i = 0; i < DETAIL_CHUNK; i++) details[i] = detail(i, null);
    expect(nextDetailChunk(details, total, null)).toBe(DETAIL_CHUNK);
    // 読めなかったまとまりは、もう頼まない。
    expect(nextDetailChunk(details, total, null, new Set([DETAIL_CHUNK]))).toBe(null);
    for (let i = DETAIL_CHUNK; i < DETAIL_CHUNK * 2; i++) details[i] = detail(i, null);
    expect(nextDetailChunk(details, total, 3)).toBe(null);
  });
});

describe("組の相手", () => {
  it("読んだ範囲の外にある、組の相手の番号を返す", () => {
    // 0（RAW）と 1（JPEG）が組。範囲が 0 だけなら相手は 1、範囲が 1〜3 なら相手は 0。組が範囲の中なら、なし。
    expect(pairPartnersOutside(FILES, 0, 1)).toEqual([1]);
    expect(pairPartnersOutside(FILES, 1, 3)).toEqual([0]);
    expect(pairPartnersOutside(FILES, 0, 2)).toEqual([]);
    expect(pairPartnersOutside(FILES, 2, 10)).toEqual([]);
  });
});

describe("表示の文", () => {
  it("露出", () => {
    expect(exposureText(detail(0, null, { shutter_s: 0.004, aperture: 4, iso: 200, focal_mm: 35.2 }))).toBe(
      "1/250　f/4　ISO 200　35mm",
    );
    expect(exposureText(detail(0, null, { shutter_s: 2.5, aperture: 2.8 }))).toBe("2.5秒　f/2.8");
    expect(exposureText(undefined)).toBe("");
  });

  it("一覧についての注意", () => {
    const scan = {
      scan_id: 1,
      root: "/card",
      roots: ["/card"],
      files: [],
      listed: 50000,
      total: 61234,
      truncated: true,
      unreadable: 2,
      skipped_links: 0,
    };
    const notes = reviewNotes(scan, 2);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toContain("61,234 件");
    expect(notes[0]).toContain("先頭の 50,000 件");
    expect(reviewNotes({ ...scan, truncated: false, unreadable: 0 }, 1)).toEqual([]);
  });
});

describe("連写のまとまり", () => {
  // 0〜2 は連写（1 がいちばんシャープ、2 が甘い）。3 は単独。4・5 は RAW と JPEG の組、6・7 も組で、2 組が連写。
  const files = [
    file(0, "A1.JPG"),
    file(1, "A2.JPG"),
    file(2, "A3.JPG"),
    file(3, "B1.JPG"),
    file(4, "C1.ARW", { pair: 5 }),
    file(5, "C1.JPG", { pair: 4 }),
    file(6, "C2.ARW", { pair: 7 }),
    file(7, "C2.JPG", { pair: 6 }),
  ];
  const bursts = burstIndex([
    { indexes: [0, 1, 2], sharpest: 1, soft: [2] },
    { indexes: [4, 5, 6, 7], sharpest: 6, soft: [4] },
  ]);

  it("まとまりがなければ、何も変えない", () => {
    const items = reviewItems(files, true);
    expect(withBursts(items, NO_BURSTS, true)).toBe(items);
    expect(burstIndex([]).keyOf.size).toBe(0);
  });

  it("畳むと、まとまりは最初の位置の 1 つになり、代表はいちばんシャープな見込みの写真", () => {
    const folded = withBursts(reviewItems(files, true), bursts, true);
    expect(folded.map((it) => it.primary)).toEqual([1, 3, 6]);
    expect(folded[0].members).toEqual([1, 0, 2]);
    expect(folded[0].burst).toEqual({ key: 0, size: 3, folded: true, soft: false });
    expect(folded[1].burst).toBeUndefined();
    // 組は 1 つの単位（2 組で 2）。含むファイルは 4 件。
    expect(folded[2].members).toEqual([6, 7, 4, 5]);
    expect(folded[2].burst).toEqual({ key: 4, size: 2, folded: true, soft: false });
  });

  it("畳まない・開いたまとまりは 1 つずつ並べ、印と甘い見込みを付ける", () => {
    const open = withBursts(reviewItems(files, true), bursts, true, new Set([0]));
    expect(open.map((it) => it.primary)).toEqual([0, 1, 2, 3, 6]);
    expect(open[2].burst).toEqual({ key: 0, size: 3, folded: false, soft: true });
    expect(open[1].burst?.soft).toBe(false);
    const flat = withBursts(reviewItems(files, true), bursts, false);
    expect(flat.map((it) => it.primary)).toEqual([0, 1, 2, 3, 4, 6]);
    // 組は、RAW の側が甘い見込みなら、組として甘い見込み。
    expect(flat[4].burst).toEqual({ key: 4, size: 2, folded: false, soft: true });
    // 組を別々に並べるときは、JPEG の側も同じまとまり。
    const separate = withBursts(reviewItems(files, false), bursts, true);
    expect(separate.map((it) => it.primary)).toEqual([1, 3, 6]);
    expect(separate[2].members).toEqual([6, 4, 5, 7]);
    expect(separate[2].burst?.size).toBe(4);
  });

  it("絞り込みで一覧に 1 つしかないまとまりには印を付けず、代表が一覧になければ最初のものを代表にする", () => {
    const items = reviewItems(files, true);
    const one = withBursts([items[0], items[3]], bursts, true);
    expect(one.map((it) => it.burst)).toEqual([undefined, undefined]);
    const withoutBest = withBursts([items[0], items[2]], bursts, true);
    expect(withoutBest).toHaveLength(1);
    expect(withoutBest[0].primary).toBe(0);
    expect(withoutBest[0].members).toEqual([0, 2]);
  });

  it("いちばんシャープな 1 枚だけ残すときに外すのは、まとまりのほかのファイル（組の相手は残す）", () => {
    // 0〜2 のまとまりは 1 を残す。4〜7 のまとまりは 6 と、その組の相手の 7 を残す。単独の 3 は関係ない。
    expect(burstExtras(files, bursts)).toEqual([0, 2, 4, 5]);
    expect([...setFiles(selectEverything(files), burstExtras(files, bursts), false)].sort()).toEqual([1, 3, 6, 7]);
    expect(burstExtras(files, NO_BURSTS)).toEqual([]);
    // 組でない相手（片方だけが組と言っている）は、残さない。
    const broken = files.map((f) => (f.index === 7 ? { ...f, pair: null } : f));
    expect(burstExtras(broken, bursts)).toEqual([0, 2, 4, 5, 7]);
  });

  it("まとまりは、新しく読めた特徴があって、間隔が空いたときだけ求め直す", () => {
    expect(shouldRefreshGroups(32, 10_000, 8_000)).toBe(true);
    expect(shouldRefreshGroups(32, 10_000, 8_001)).toBe(false);
    expect(shouldRefreshGroups(0, 10_000, 0)).toBe(false);
  });

  it("特徴の読み残しは、上限まで同じ範囲を読み直してから、次へ進む", () => {
    expect(featureChunkStep(0, 1)).toBe("next");
    expect(featureChunkStep(3, 1)).toBe("retry");
    expect(featureChunkStep(3, 2)).toBe("retry");
    expect(featureChunkStep(3, 3)).toBe("next");
  });

  it("畳んだまとまりの選ばれ方と、甘い見込みのファイル", () => {
    const folded = withBursts(reviewItems(files, true), bursts, true);
    expect(itemState(new Set([0, 1, 2]), folded[0])).toBe("all");
    expect(itemState(new Set([1]), folded[0])).toBe("some");
    expect(itemState(new Set([3]), folded[0])).toBe("none");
    // 畳んだまとまりを外すと、含むファイルがすべて外れる。
    expect([...setItems(selectEverything(files), [folded[0]], false)].sort()).toEqual([3, 4, 5, 6, 7]);
    // 甘い見込みは、組の相手も含む。
    expect(softFiles(files, bursts)).toEqual([2, 4, 5]);
  });
});
