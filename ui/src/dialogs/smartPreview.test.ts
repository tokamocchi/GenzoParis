import { describe, expect, it } from "vitest";

import {
  addBuildReport,
  describeSmartPreviewBuild,
  describeSmartPreviewDiscard,
  EMPTY_BUILD_REPORT,
  failureLine,
} from "./smartPreviewLogic";

describe("スマートプレビューの結果の文", () => {
  it("1 枚ずつの結果を足し合わせる", () => {
    const failed = { variant_id: 7, name: "A.ARW", message: "ファイルが見つかりません" };
    const r = addBuildReport(
      addBuildReport(EMPTY_BUILD_REPORT, { built: 1, bytes: 1000, skipped_videos: 0, failed: [] }),
      { built: 0, bytes: 0, skipped_videos: 1, failed: [failed] },
    );
    expect(r).toEqual({ built: 1, bytes: 1000, skipped_videos: 1, failed: [failed] });
    expect(EMPTY_BUILD_REPORT.failed).toEqual([]);
    expect(failureLine(failed)).toBe("A.ARW: ファイルが見つかりません");
    expect(failureLine({ ...failed, name: "" })).toBe("写真 7: ファイルが見つかりません");
  });

  it("0 件の項目は出さない", () => {
    expect(describeSmartPreviewBuild(EMPTY_BUILD_REPORT)).toEqual(["作るものがありませんでした。"]);
    const lines = describeSmartPreviewBuild({ built: 2, bytes: 3 * 1024 * 1024, skipped_videos: 0, failed: [] }, 5);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("2 枚のスマートプレビューを作りました");
    expect(lines[1]).toBe("途中でやめました（残り 5 枚）。");
    expect(describeSmartPreviewDiscard(0)).toBe("消すスマートプレビューはありませんでした。");
    expect(describeSmartPreviewDiscard(3)).toBe("3 件のスマートプレビューを消しました。");
  });
});
