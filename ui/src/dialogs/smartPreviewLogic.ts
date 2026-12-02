// スマートプレビュー（PRV-05）のダイアログの結果の文（画面に依らない）。

import type { SmartPreviewBuildReport, SmartPreviewFailure } from "../api/types";
import { formatBytes } from "../format";

const n = (v: number) => v.toLocaleString();

/** 1 枚ずつ作った結果を足し合わせる。 */
export function addBuildReport(a: SmartPreviewBuildReport, b: SmartPreviewBuildReport): SmartPreviewBuildReport {
  return {
    built: a.built + b.built,
    bytes: a.bytes + b.bytes,
    skipped_videos: a.skipped_videos + b.skipped_videos,
    failed: [...a.failed, ...b.failed],
  };
}

export const EMPTY_BUILD_REPORT: SmartPreviewBuildReport = { built: 0, bytes: 0, skipped_videos: 0, failed: [] };

/** 作った結果の文（0 件の項目は出さない）。`cancelled` は途中でやめたときの、残りの枚数。 */
export function describeSmartPreviewBuild(r: SmartPreviewBuildReport, cancelled = 0): string[] {
  const out: string[] = [];
  if (r.built > 0) out.push(`${n(r.built)} 枚のスマートプレビューを作りました（合計 ${formatBytes(r.bytes)}）。`);
  if (r.skipped_videos > 0) out.push(`${n(r.skipped_videos)} 件は動画なので飛ばしました。`);
  if (r.failed.length > 0) out.push(`${n(r.failed.length)} 枚は作れませんでした。`);
  if (cancelled > 0) out.push(`途中でやめました（残り ${n(cancelled)} 枚）。`);
  if (out.length === 0) out.push("作るものがありませんでした。");
  return out;
}

/** 消した結果の文。 */
export function describeSmartPreviewDiscard(removed: number): string {
  return removed > 0 ? `${n(removed)} 件のスマートプレビューを消しました。` : "消すスマートプレビューはありませんでした。";
}

/** 失敗した写真の 1 行。 */
export function failureLine(f: SmartPreviewFailure): string {
  return `${f.name || `写真 ${f.variant_id}`}: ${f.message}`;
}
