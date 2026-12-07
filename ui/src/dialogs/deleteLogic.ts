// 削除のダイアログ（FILE-01）の説明・計画の要約・結果のまとめ（DOM を使わない純粋な計算）。
//
// 削除は 3 つの別々の操作と、RAW と JPEG の組の片方だけをゴミ箱へ移す操作（genzo-api の delete.rs）。どれも計画（影響の一覧）を見せてから実行し、計画の後に
// カタログが変わっていれば、コアは実行せずに PlanOutdated（kind は conflict）を返す。

import type { DeleteKind, DeletePlan, DeleteReport, ErrorInfo, FileIssue, VariantId, VariantSummary } from "../api/types";
import { type Notice, baseName, formatCount } from "./dialogFormat";

export interface DeleteKindOption {
  kind: DeleteKind;
  label: string;
  description: string;
  /** 元のファイルに触れるか（危険の色で示す）。 */
  danger: boolean;
  /** RAW と JPEG の組の片方だけを移す種類（組の写真を選んでいるときだけ出す）。 */
  pairOnly?: boolean;
}

export const DELETE_KIND_OPTIONS: DeleteKindOption[] = [
  {
    kind: "remove_from_catalog",
    label: "カタログから除去",
    description:
      "カタログの登録だけを消します。元のファイルは残ります。カタログにだけある情報（評価・フラグ・カラーラベル・キャプション・キーワードの付与・現像設定・履歴・仮想コピーなど）も消えます。同じフォルダを取り込み直すと、これらのない状態で登録し直します。",
    danger: false,
  },
  {
    kind: "trash",
    label: "ゴミ箱に移す",
    description:
      "元のファイルを OS のゴミ箱へ移し、カタログからも除去します（カタログにだけある評価・現像設定なども消えます）。ファイルはゴミ箱から元に戻せます。ゴミ箱を使えないと分かった場合は、移さずに失敗にします。OS によっては（Windows）、ゴミ箱の大きさを超えるファイルなどで「完全に削除しますか」と確かめることがあります。そのときは「いいえ」を選んでください（「はい」を選ぶと、ゴミ箱を通さずに削除されることがあります）。",
    danger: true,
  },
  {
    kind: "trash_jpeg",
    label: "JPEG だけをゴミ箱に移す",
    description:
      "RAW と同時記録の JPEG の両方がある写真の、JPEG のファイルだけを OS のゴミ箱へ移します。写真は RAW のまま残り、評価・現像設定・仮想コピーなどもそのままです。両方がない写真は対象にしません。",
    danger: true,
    pairOnly: true,
  },
  {
    kind: "trash_raw",
    label: "RAW だけをゴミ箱に移す",
    description:
      "RAW と同時記録の JPEG の両方がある写真の、RAW のファイルだけを OS のゴミ箱へ移します。写真は残り、JPEG を元に表示・現像します（評価・現像設定・仮想コピーなどはそのまま。RAW 向けの調整は JPEG では見え方が変わることがあります）。両方がない写真は対象にしません。",
    danger: true,
    pairOnly: true,
  },
  {
    kind: "virtual_copies",
    label: "仮想コピーだけを削除",
    description: "選んだ仮想コピーを削除します。マスター（元の写真）と元のファイルはそのままです。",
    danger: false,
  },
];

/** RAW と JPEG の組の片方だけを移す種類か。 */
export function isPairKind(kind: DeleteKind): boolean {
  return kind === "trash_raw" || kind === "trash_jpeg";
}

/** ゴミ箱へファイルを移す種類か（実行中に進捗を出す）。 */
export function movesToTrash(kind: DeleteKind): boolean {
  return kind === "trash" || isPairKind(kind);
}

/**
 * 選んだ写真に RAW と JPEG の組があるかもしれないか（組の片方だけを移す選択肢を出すか）。読み込み済みの
 * 項目で組と分かるものがあれば真。読み込んでいない（分からない）項目があれば、コアに確かめさせるため真。
 */
export function mayHavePairs(
  ids: readonly VariantId[],
  lookup: (id: VariantId) => Pick<VariantSummary, "has_sidecar_jpeg"> | undefined,
): boolean {
  return ids.some((id) => {
    const s = lookup(id);
    return s === undefined || s.has_sidecar_jpeg;
  });
}

export function deleteKindLabel(kind: DeleteKind): string {
  return DELETE_KIND_OPTIONS.find((o) => o.kind === kind)?.label ?? kind;
}

export interface DeletePlanSummary {
  /** 対象の variant（マスターと仮想コピー）。 */
  variants: number;
  masters: number;
  virtualCopies: number;
  /** 対象の写真・動画（asset）。 */
  assets: number;
  /** 影響を受けるファイル（同時記録の JPEG を含む）。 */
  files: number;
  /** 場所の分からないファイル（ボリュームが接続されていない）。 */
  filesWithoutPath: number;
  /**
   * 場所の分からないファイルを含む写真・動画（asset）。ゴミ箱へ移すときは、移さずに失敗にしてカタログに
   * 残す（genzo-api の delete.rs の trash_asset）。
   */
  assetsWithoutPath: number;
  /** ゴミ箱へ移す予定のファイル（場所の分からないファイルを含む写真のファイルを除く）。 */
  trashableFiles: number;
  /** RAW と組の JPEG（IMP-06。RAW と同じ 1 枚の写真として、一緒に対象になる）の数。 */
  pairedJpegs: number;
  /** 選んだもの以外も対象になったか（同じ写真のマスター・仮想コピー）。 */
  includesUnselected: boolean;
}

export function summarizeDeletePlan(plan: DeletePlan, selectedIds: readonly number[]): DeletePlanSummary {
  const selected = new Set(selectedIds);
  const masters = plan.variants.filter((v) => v.is_master).length;
  const unknownAssets = new Set(plan.files.filter((f) => f.path === null).map((f) => f.asset_id));
  return {
    variants: plan.variants.length,
    masters,
    virtualCopies: plan.variants.length - masters,
    assets: plan.assets.length,
    files: plan.files.length,
    filesWithoutPath: plan.files.filter((f) => f.path === null).length,
    assetsWithoutPath: unknownAssets.size,
    trashableFiles: plan.files.filter((f) => !unknownAssets.has(f.asset_id)).length,
    pairedJpegs: plan.files.filter((f) => f.role === "sidecar_jpeg").length,
    includesUnselected: plan.variants.some((v) => !selected.has(v.variant_id)),
  };
}

/** 計画の説明の文（画面の確認の文）。 */
export function describeDeletePlan(kind: DeleteKind, s: DeletePlanSummary): string[] {
  const lines: string[] = [];
  const variantsNote =
    s.virtualCopies > 0 ? `（仮想コピー ${formatCount(s.virtualCopies)} 件を含む ${formatCount(s.variants)} 件）` : "";
  switch (kind) {
    case "remove_from_catalog":
      lines.push(`${formatCount(s.assets)} 枚の写真・動画をカタログから除去します${variantsNote}。`);
      lines.push(`元のファイル ${formatCount(s.files)} 個は残ります。`);
      break;
    case "trash": {
      lines.push(`${formatCount(s.trashableFiles)} 個のファイルを OS のゴミ箱へ移します。`);
      const removable = s.assets - s.assetsWithoutPath;
      lines.push(
        `${formatCount(removable)} 枚の写真・動画をカタログから除去します${s.assetsWithoutPath === 0 ? variantsNote : ""}。`,
      );
      lines.push("移す前にファイルを確かめ、元の場所が見えない（ドライブが外れているなど）写真は、移さずにカタログに残します。");
      break;
    }
    case "virtual_copies":
      lines.push(`${formatCount(s.variants)} 件の仮想コピーを削除します。元のファイルは変わりません。`);
      break;
    case "trash_raw":
    case "trash_jpeg": {
      const side = kind === "trash_raw" ? "RAW" : "JPEG";
      const rest = kind === "trash_raw" ? "JPEG" : "RAW";
      lines.push(
        `RAW と JPEG の両方がある ${formatCount(s.assets)} 枚の、${side} のファイル ${formatCount(s.trashableFiles)} 個を OS のゴミ箱へ移します。`,
      );
      lines.push(`写真はカタログに残り、${rest} を元に表示します（評価・現像設定・仮想コピーなどはそのままです）。`);
      lines.push("移す前にファイルを確かめ、元の場所が見えない（ドライブが外れているなど）写真は移しません。");
      break;
    }
  }
  if (s.pairedJpegs > 0 && (kind === "trash" || kind === "remove_from_catalog")) {
    lines.push(
      kind === "trash"
        ? `RAW と同時記録の JPEG（${formatCount(s.pairedJpegs)} 組）は 1 枚の写真なので、RAW と JPEG の両方のファイルをゴミ箱へ移します（一覧に両方を挙げています）。`
        : `RAW と同時記録の JPEG（${formatCount(s.pairedJpegs)} 組）は 1 枚の写真なので、両方の登録を除きます（ファイルは残ります）。`,
    );
  }
  if (s.includesUnselected && kind !== "virtual_copies") {
    lines.push("選んだ写真と同じ元ファイルのマスター・仮想コピーも、まとめて対象になります。");
  }
  if (s.assetsWithoutPath > 0 && movesToTrash(kind)) {
    lines.push(
      `${formatCount(s.assetsWithoutPath)} 枚は、場所の分からないファイル（${formatCount(
        s.filesWithoutPath,
      )} 個。ドライブが接続されていない可能性があります）を含むため、ゴミ箱へは移せず、失敗としてカタログに残します。`,
    );
  }
  return lines;
}

/** 計画の一覧に出す行の上限（仮置き: 200。残りは件数だけ出す）。 */
export const PLAN_LIST_LIMIT = 200;

/** 計画のファイルの一覧（パスが分からないものは「場所不明」）。 */
export function planFileLines(plan: DeletePlan, limit = PLAN_LIST_LIMIT): { lines: string[]; rest: number } {
  const lines = plan.files.slice(0, limit).map((f) => {
    const role = f.role === "sidecar_jpeg" ? "（同時記録の JPEG）" : "";
    return f.path ? `${f.path}${role}` : `場所不明のファイル（ID ${f.file_id}）${role}`;
  });
  return { lines, rest: Math.max(0, plan.files.length - limit) };
}

/** 計画の variant の一覧（仮想コピーの削除の確認で出す）。 */
export function planVariantLines(plan: DeletePlan, limit = PLAN_LIST_LIMIT): { lines: string[]; rest: number } {
  const lines = plan.variants.slice(0, limit).map((v) => {
    const kind = v.is_master ? "マスター" : "仮想コピー";
    return v.name ? `${kind}「${v.name}」（ID ${v.variant_id}）` : `${kind}（ID ${v.variant_id}）`;
  });
  return { lines, rest: Math.max(0, plan.variants.length - limit) };
}

/** 計画が古くなった（計画し直して確認し直す）エラーか。 */
export function isOutdatedPlanError(e: ErrorInfo): boolean {
  if (e.kind === "conflict") return true;
  // 確認待ちの計画は古いものから捨てる（genzo-api の PlanStore）。見つからなければ計画し直す。
  return e.kind === "not_found" && e.message.includes("削除の計画");
}

/**
 * 失敗の理由の文から、そのファイルのパスを除く（コアの文は「ゴミ箱へ移動できません（<パス>）: <理由>」の
 * ように、パスを括弧に入れる。genzo-api の error.rs）。パスが空なら空の括弧を除く。
 */
export function stripPathFromReason(reason: string, path: string): string {
  let r = reason;
  if (path) r = r.split(path).join("");
  return r
    .replace(/（\s*）|\(\s*\)/g, "")
    .replace(/\s+:/g, ":")
    .trim();
}

/**
 * 失敗したファイルを、パスを除いた理由ごとにまとめた行（多い順。`limit` 種類まで）。例のファイル名を
 * 3 つまで添える（同じ原因の失敗が、パスの違いで別の理由として数えられないようにする）。
 */
export function groupFileIssues(issues: readonly FileIssue[], unit: string, limit = 5): string[] {
  const groups = new Map<string, string[]>();
  for (const f of issues) {
    const reason = stripPathFromReason(f.reason, f.path) || "理由は不明";
    const list = groups.get(reason) ?? [];
    list.push(f.path);
    groups.set(reason, list);
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const lines: string[] = [];
  for (const [reason, paths] of sorted.slice(0, limit)) {
    const names = paths.filter(Boolean).slice(0, 3).map(baseName);
    const more = paths.length - names.length;
    const example =
      names.length > 0 ? `: ${names.join("、")}${more > 0 ? ` ほか ${formatCount(more)} ${unit}` : ""}` : "";
    lines.push(`・${reason}（${formatCount(paths.length)} ${unit}）${example}`);
  }
  if (sorted.length > limit) lines.push(`・ほか ${formatCount(sorted.length - limit)} 種類の理由`);
  return lines;
}

/** 実行の結果の説明。 */
export function describeDeleteReport(kind: DeleteKind, r: DeleteReport): Notice {
  const lines: string[] = [];
  let message: string;
  switch (kind) {
    case "virtual_copies":
      message = `${formatCount(r.removed_variants.length)} 件の仮想コピーを削除しました`;
      break;
    case "remove_from_catalog":
      message = `${formatCount(r.removed_assets.length)} 枚をカタログから除去しました（元のファイルは残っています）`;
      break;
    case "trash":
      message = `${formatCount(r.trashed_files.length)} 個のファイルをゴミ箱へ移し、${formatCount(
        r.removed_assets.length,
      )} 枚をカタログから除去しました`;
      break;
    case "trash_raw":
    case "trash_jpeg":
      message = `${kind === "trash_raw" ? "RAW" : "JPEG"} のファイル ${formatCount(
        r.trashed_files.length,
      )} 個をゴミ箱へ移しました（写真はカタログに残っています）`;
      break;
  }
  if (r.skipped_missing.length > 0) {
    lines.push(
      isPairKind(kind)
        ? `見つからなかったファイル ${formatCount(r.skipped_missing.length)} 個は移さずに、写真の登録から外しました:`
        : `見つからなかったファイル ${formatCount(r.skipped_missing.length)} 個は移さずに、カタログから除去しました:`,
      ...r.skipped_missing.slice(0, 3).map((p) => `・${baseName(p)}`),
    );
    if (r.skipped_missing.length > 3) lines.push(`・ほか ${formatCount(r.skipped_missing.length - 3)} 個`);
  }
  if (r.failed.length > 0) {
    lines.push(
      `${formatCount(r.failed.length)} 枚はゴミ箱へ移せなかったため、カタログに残しています:`,
      ...groupFileIssues(r.failed, "枚", 3),
      "ドライブの接続・権限を確かめてから、もう一度削除してください。",
    );
  }
  let level: Notice["level"] = "success";
  if (r.failed.length > 0) {
    const done = isPairKind(kind) ? r.trashed_files.length + r.skipped_missing.length : r.removed_variants.length;
    level = done > 0 ? "warning" : "error";
  }
  else if (r.skipped_missing.length > 0) level = "warning";
  return { level, message, detail: lines.length > 0 ? lines.join("\n") : undefined };
}
