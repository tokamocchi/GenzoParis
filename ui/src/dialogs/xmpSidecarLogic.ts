// XMP サイドカー（FILE-06）の結果の文（画面に依らない）。

import type { SidecarReadReport, SidecarWriteReport } from "../api/types";

const n = (v: number) => v.toLocaleString();

/** 書き出しの結果の文（0 件の項目は出さない。何もなければ「書き出すものがありませんでした」）。 */
export function describeSidecarWrite(r: SidecarWriteReport): string[] {
  const out: string[] = [];
  if (r.written > 0) {
    out.push(
      r.replaced > 0
        ? `${n(r.written)} 件の .xmp を書きました（うち ${n(r.replaced)} 件は置き換え。元のものは .xmp.bak にあります）。`
        : `${n(r.written)} 件の .xmp を書きました。`,
    );
  }
  if (r.skipped_existing > 0) out.push(`${n(r.skipped_existing)} 件は、既に .xmp があるので飛ばしました。`);
  if (r.skipped_offline > 0) out.push(`${n(r.skipped_offline)} 件は、元のファイルの場所が分からないので飛ばしました。`);
  if (r.failed.length > 0) out.push(`${n(r.failed.length)} 件は書けませんでした。`);
  if (out.length === 0) out.push("書き出すものがありませんでした。");
  return out;
}

/** 読み込みの結果の文。 */
export function describeSidecarRead(r: SidecarReadReport): string[] {
  const out: string[] = [];
  if (r.applied > 0) out.push(`${n(r.applied)} 枚に .xmp の値を入れました。`);
  if (r.missing > 0) out.push(`${n(r.missing)} 枚は .xmp がありませんでした。`);
  if (r.empty > 0) out.push(`${n(r.empty)} 枚は、.xmp に読める項目がありませんでした。`);
  if (r.skipped_offline > 0) out.push(`${n(r.skipped_offline)} 枚は、元のファイルの場所が分からないので飛ばしました。`);
  if (r.unknown_labels > 0) out.push(`${n(r.unknown_labels)} 枚は、知らない名前のカラーラベルを読み飛ばしました。`);
  if (r.failed.length > 0) out.push(`${n(r.failed.length)} 枚は読めませんでした。`);
  if (out.length === 0) out.push("読み込むものがありませんでした。");
  return out;
}
