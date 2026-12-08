import { describe, expect, it } from "vitest";

import type { ErrorInfo } from "../api/types";

import {
  baseName,
  describeGarbage,
  describeIntegrity,
  ensureDbExtension,
  formatJobAmount,
  formatJobProgress,
  formatBackgroundProgress,
  formatLocalDateTime,
  groupErrors,
  groupReasons,
  joinPath,
  parentDir,
  shortenDetail,
  sortJobs,
} from "./dialogFormat";
import { MAX_RESULTS, clearResults, recordResult, removeResult, resultEntries } from "./resultLog";

describe("日時", () => {
  it("現地時刻で表示する", () => {
    expect(formatLocalDateTime("2026-10-12T05:03:04Z", 540)).toBe("2026-10-12 14:03:04");
    expect(formatLocalDateTime("2026-10-12T05:03:04.123456Z", 0)).toBe("2026-10-12 05:03:04");
    expect(formatLocalDateTime("2026-01-01T02:00:00Z", -300)).toBe("2025-12-31 21:00:00");
    expect(formatLocalDateTime("2026-10-12T05:03:04+09:00", 540)).toBe("2026-10-12 05:03:04");
  });

  it("読めなければそのまま", () => {
    expect(formatLocalDateTime("bad", 540)).toBe("bad");
  });

  it("ずれを省くと OS の現地時刻（形だけ確かめる）", () => {
    expect(formatLocalDateTime("2026-10-12T05:03:04Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe("パス", () => {
  it("名前とフォルダ", () => {
    expect(baseName("/a/b/catalog.db")).toBe("catalog.db");
    expect(baseName("C:\\Users\\me\\Pictures\\GenzoParis\\catalog.db")).toBe("catalog.db");
    expect(parentDir("/a/b/catalog.db")).toBe("/a/b");
    expect(parentDir("C:\\catalog.db")).toBe("C:\\");
    expect(parentDir("/catalog.db")).toBe("/");
    expect(parentDir("catalog.db")).toBeNull();
  });

  it("フォルダと名前をつなぐ（区切りはフォルダの書き方に合わせる）", () => {
    expect(joinPath("/home/u/Pictures", "a.db")).toBe("/home/u/Pictures/a.db");
    expect(joinPath("/", "a.db")).toBe("/a.db");
    expect(joinPath("C:\\Users\\me", "a.db")).toBe("C:\\Users\\me\\a.db");
    expect(joinPath("D:\\", "a.db")).toBe("D:\\a.db");
    expect(joinPath(" /x/ ", "a.db")).toBe("/x/a.db");
    expect(joinPath("", "a.db")).toBe("a.db");
  });

  it(".db を付ける", () => {
    expect(ensureDbExtension("/a/main")).toBe("/a/main.db");
    expect(ensureDbExtension("/a/main.db")).toBe("/a/main.db");
    expect(ensureDbExtension("/a/main.DB")).toBe("/a/main.DB");
    expect(ensureDbExtension("/a.b/main.catalog")).toBe("/a.b/main.catalog.db");
    expect(ensureDbExtension("  ")).toBe("");
  });
});

describe("ジョブ", () => {
  it("進み具合の表示", () => {
    expect(formatJobProgress({ kind: "import", done: 120, total: 500 })).toBe("取り込み 120/500");
    expect(formatBackgroundProgress({ done: 1200, total: 1500 })).toBe("サムネイル・プレビューの作り直し 1,200/1,500");
    expect(formatBackgroundProgress({ done: 9, total: 5 })).toBe("サムネイル・プレビューの作り直し 5/5");
    expect(formatJobProgress({ kind: "export", done: 0, total: 0 })).toBe("書き出し…");
    expect(formatJobProgress({ kind: "import", done: 1500, total: 12000 })).toBe("取り込み 1,500/12,000");
    expect(formatJobProgress({ kind: "collect_garbage", done: 5, total: 3 })).toBe("キャッシュの整理 3/3");
    expect(formatJobProgress({ kind: "video_proxy", done: 0, total: 0 })).toBe("再生用のファイルの作成…");
    // コピー取り込みの準備（重複の確認・メタデータの読み取り）は、段階の名前を付けて数える。
    expect(formatJobProgress({ kind: "import", stage: "prepare", done: 128, total: 2500 })).toBe(
      "取り込みの準備 128/2,500",
    );
    expect(formatJobProgress({ kind: "import", stage: "prepare", done: 0, total: 0 })).toBe("取り込みの準備…");
    expect(formatJobProgress({ kind: "import", stage: "copy", done: 700, total: 2784 })).toBe(
      "取り込みのコピー 700/2,784",
    );
    expect(formatJobProgress({ kind: "import", stage: null, done: 3, total: 4 })).toBe("取り込み 3/4");
    // 動画の再生用のファイルは、進み具合が動画の位置（ミリ秒）なので割合で出す。
    expect(formatJobProgress({ kind: "video_proxy", done: 12_300, total: 75_200 })).toBe("再生用のファイルの作成 16%");
    expect(formatJobAmount({ kind: "video_proxy", done: 80_000, total: 75_200 })).toBe("100%");
    expect(formatJobAmount({ kind: "import", done: 1500, total: 12000 })).toBe("1,500 / 12,000");
    expect(formatJobAmount({ kind: "import", done: 0, total: 0 })).toBe("");
  });

  it("キャッシュの整理の結果（動画の再生用のファイル・スクラブ表示の作り置きを含む。古いコアでは 0）", () => {
    const r = {
      type: "collect_garbage" as const,
      thumbnails_removed: 2,
      previews_removed: 1200,
      temp_files_removed: 0,
    };
    expect(describeGarbage(r)).toBe(
      "キャッシュを整理しました（サムネイル 2 件・プレビュー 1,200 件・動画の再生用のファイル 0 個・スクラブ表示の作り置き 0 本分・一時ファイル 0 個を削除）",
    );
    expect(describeGarbage({ ...r, video_proxies_removed: 3 })).toContain("動画の再生用のファイル 3 個");
    expect(describeGarbage({ ...r, video_scrubs_removed: 4 })).toContain("スクラブ表示の作り置き 4 本分");
  });

  it("実行中を先に、新しい順", () => {
    const jobs = {
      1: { jobId: 1, state: "running" as const },
      2: { jobId: 2, state: "succeeded" as const },
      3: { jobId: 3, state: "running" as const },
      4: { jobId: 4, state: "failed" as const },
    };
    expect(sortJobs(jobs).map((j) => j.jobId)).toEqual([3, 1, 4, 2]);
  });
});

describe("結果のまとめ", () => {
  it("詳細チェック", () => {
    expect(describeIntegrity({ ok: true, integrity_errors: [], foreign_key_violations: [], fts_error: null })).toEqual({
      ok: true,
      lines: ["問題は見つかりませんでした"],
    });
    const bad = describeIntegrity({
      ok: false,
      integrity_errors: ["row 1 missing"],
      foreign_key_violations: [],
      fts_error: "索引が壊れています",
    });
    expect(bad.ok).toBe(false);
    expect(bad.lines).toEqual([
      "データベースの整合性の問題: 1 件",
      "・row 1 missing",
      "テキスト検索の索引の問題: 索引が壊れています",
    ]);
  });

  it("エラーの種類ごとにまとめる（例の文は違うものだけ・案内は最初のもの・上限）", () => {
    const e = (kind: ErrorInfo["kind"], message: string, hint: string | null = null): ErrorInfo => ({
      kind,
      message,
      user_actionable: true,
      retryable: false,
      hint,
    });
    const errors = [
      e("worker", "w"),
      e("file_access", "a", null),
      e("file_access", "a", "接続を確かめてください"),
      e("file_access", "b", "別の案内"),
      e("file_access", "c"),
      e("gpu", "g"),
    ];
    expect(groupErrors(errors, "枚", 2)).toEqual([
      "・ファイルにアクセスできない（4 枚）",
      "　例: a",
      "　例: b",
      "　→ 接続を確かめてください",
      "・画像の処理（ワーカー）のエラー（1 枚）",
      "　例: w",
      "・ほか 1 種類の理由",
    ]);
  });

  it("通知の詳細を短くする", () => {
    expect(shortenDetail(undefined)).toBeUndefined();
    expect(shortenDetail("a\nb", 2)).toBe("a\nb");
    expect(shortenDetail("a\nb\nc", 2)).toBe("a\nb\n…（続きは上の帯の「結果」で見られます）");
  });

  it("結果の記録（詳細があるものだけ・新しい順・上限）", () => {
    clearResults();
    recordResult({ level: "success", message: "詳細なし" });
    expect(resultEntries()).toEqual([]);
    for (let i = 0; i < MAX_RESULTS + 2; i++) recordResult({ level: "warning", message: `m${i}`, detail: "d" }, 1000 + i);
    const list = resultEntries();
    expect(list).toHaveLength(MAX_RESULTS);
    expect(list[0].message).toBe(`m${MAX_RESULTS + 1}`);
    removeResult(list[0].id);
    expect(resultEntries()[0].message).toBe(`m${MAX_RESULTS}`);
    clearResults();
    expect(resultEntries()).toEqual([]);
  });

  it("理由ごとの件数（多い順・上限）", () => {
    expect(groupReasons(["a", "b", "a", "c", "a", "b"], "枚", 2)).toEqual([
      "・a（3 枚）",
      "・b（2 枚）",
      "・ほか 1 種類の理由",
    ]);
  });
});
