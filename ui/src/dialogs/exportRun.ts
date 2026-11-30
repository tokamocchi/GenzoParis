// 書き出しの開始と、ダイアログを開かない書き出し（EXP-10）。
//
// - startExport: 入力（ExportForm）で書き出しのジョブを始め、前回の設定・最近使った書き出し先をブラウザに保存して、
//   終わったら結果を知らせる（書き出しのダイアログと、下の 2 つで共通）。入力で選んでいれば、書き出した後に、
//   書き出したファイルの場所を OS のファイル管理で表示する。
// - exportWithPrevious: 前回と同じ設定・同じ書き出し先で、すぐ書き出す（Lightroom Classic の「前回と同じ設定で
//   書き出し」に当たる。Ctrl / ⌘ + Alt + Shift + E）。前回の設定がない・そのままでは書き出せないときは、書き出しの
//   ダイアログを開く。
// - exportWithPreset: 書き出しプリセットの設定で、すぐ書き出す（Lightroom Classic の「プリセットで書き出し」に
//   当たる。上の帯の「書き出し」の横のメニュー）。書き出し先のないプリセットは、その場でフォルダを選ぶ。プリセット
//   だけでは書き出せない（透かしのファイルを選び直す必要があるなど）ときは、そのプリセットを選んだ状態で書き出しの
//   ダイアログを開く。
//
// どれも確認を挟まずに始める（同じ名前があるときの扱いなどは、保存した設定のまま）。始めたことは通知と上の帯の
// ジョブの表示で分かり、ジョブの表示から取り消せる。

import * as appApi from "../api/app";
import * as core from "../api/core";
import type { OutputColorSpace, PresetInfo, VariantId } from "../api/types";
import { actions, appStore } from "../state/app";
import { waitJobUntilClosed } from "./catalogActions";
import { formatCount } from "./dialogFormat";
import {
  type ExportForm,
  addRecentDestination,
  describeExportJob,
  firstExportedPath,
  formForPreset,
  requestFromForm,
  restoreExportForm,
  restoreRecentDestinations,
  savedExport,
} from "./exportLogic";
import { chooseFolder } from "./native";
import { notifyResult } from "./resultLog";
import { loadStored, saveStored } from "./storage";

/** 前回の設定（入力・選んだプリセット）を保存するキー。 */
export const EXPORT_STORE_KEY = "export.last";
/** 最近使った書き出し先を保存するキー。 */
export const RECENT_DESTINATIONS_KEY = "export.recentDestinations";

/** 最近使った書き出し先（新しい順）。 */
export function recentDestinations(): string[] {
  return restoreRecentDestinations(loadStored(RECENT_DESTINATIONS_KEY));
}

/** 開いているカタログの、書き出しの既定の色空間。 */
function defaultColorSpace(): OutputColorSpace {
  return appStore.get().catalog?.core_settings.default_export_color_space ?? "srgb";
}

/** 書き出しの終わりを待って、結果を知らせる（選んでいれば、書き出したファイルの場所を表示する）。 */
async function followExport(jobId: number, openFolder: boolean): Promise<void> {
  try {
    const info = await waitJobUntilClosed(jobId);
    // 終わる前にカタログを閉じた（取り消したことは閉じる処理が知らせる）。
    if (info === "closed") return;
    const notice = describeExportJob(info);
    if (notice) notifyResult(notice);
    const report = info.result?.type === "export" ? info.result : null;
    const shown = openFolder && report ? firstExportedPath(report) : null;
    if (shown !== null) {
      // 表示できなくても、書き出しは済んでいる（結果は知らせてある）。
      await appApi.revealPath(shown).catch((e) => actions.reportError(e, "書き出したファイルの場所を表示できません"));
    }
  } catch (e) {
    actions.reportError(e, "書き出しの結果を受け取れません");
  }
}

/**
 * 書き出しを始める。入力に誤りがある・コアが始められなかったら例外（呼び出し側が知らせる）。始めたら、入力を前回の
 * 設定として、書き出し先を最近使った書き出し先として保存する。
 */
export async function startExport(variantIds: VariantId[], form: ExportForm, presetId: string | null): Promise<void> {
  const request = requestFromForm(form);
  if (!request) throw new Error("書き出しの設定に誤りがあります（書き出しのダイアログで確かめてください）");
  const jobId = await core.exportVariants(variantIds, request.settings, request.destDir, request.naming, request.subfolder);
  saveStored(EXPORT_STORE_KEY, savedExport(form, defaultColorSpace(), presetId));
  saveStored(RECENT_DESTINATIONS_KEY, addRecentDestination(recentDestinations(), request.destDir));
  actions.trackJob(jobId, "export", `書き出し: ${formatCount(variantIds.length)} 件`);
  void followExport(jobId, request.openFolder);
}

/** 始めたことの知らせ（ダイアログを開かない書き出しは、何が起きたかが画面に出ないため）。 */
function notifyStarted(what: string, count: number, destDir: string): void {
  actions.notify("info", `${what}で書き出しています（${formatCount(count)} 件）`, `書き出し先: ${destDir.trim()}`);
}

/** 前回と同じ設定・同じ書き出し先で、すぐ書き出す（モジュールの説明）。 */
export async function exportWithPrevious(variantIds: VariantId[]): Promise<void> {
  if (variantIds.length === 0) return;
  const saved = loadStored(EXPORT_STORE_KEY);
  const form = saved === null ? null : restoreExportForm(saved, defaultColorSpace());
  if (!form || !requestFromForm(form)) {
    actions.openDialog({ kind: "export", variantIds });
    actions.notify(
      "info",
      saved === null
        ? "前回の書き出しの設定がまだないため、書き出しのダイアログを開きました"
        : "前回の設定のままでは書き出せないため、書き出しのダイアログを開きました（赤い説明の項目を直してください）",
    );
    return;
  }
  try {
    const presetId = (saved as { presetId?: unknown }).presetId;
    await startExport(variantIds, form, typeof presetId === "string" ? presetId : null);
    notifyStarted("前回と同じ設定", variantIds.length, form.destDir);
  } catch (e) {
    actions.reportError(e, "書き出しを始められません");
  }
}

/** 書き出しプリセットの設定で、すぐ書き出す（モジュールの説明）。 */
export async function exportWithPreset(variantIds: VariantId[], preset: PresetInfo): Promise<void> {
  if (variantIds.length === 0) return;
  const settings = preset.export;
  if (!settings || preset.problem !== null) {
    actions.notify("error", `書き出しプリセット「${preset.name}」は使えません`, preset.problem ?? undefined);
    return;
  }
  try {
    let destDir = settings.destination;
    // 書き出し先のないプリセットのために、その場で選んだフォルダ。
    let picked: string | null = null;
    if (destDir === null) {
      // 書き出し先のないプリセット: その場で選ぶ（最初の場所は、最近使った書き出し先）。取り消したら何もしない。
      picked = await chooseFolder(`「${preset.name}」の書き出し先のフォルダを選ぶ`, recentDestinations()[0] ?? null);
      if (picked === null) return;
      destDir = picked;
    }
    const form = formForPreset(settings, defaultColorSpace(), destDir);
    if (!requestFromForm(form)) {
      // 選んだフォルダは、ダイアログの書き出し先に引き継ぐ（前回の書き出し先に戻さない。PR #39 の Codex の指摘）。
      actions.openDialog({
        kind: "export",
        variantIds,
        presetId: preset.id,
        ...(picked === null ? {} : { destDir: picked }),
      });
      actions.notify(
        "info",
        `書き出しプリセット「${preset.name}」だけでは書き出せないため、書き出しのダイアログを開きました（赤い説明の項目を直してください）`,
      );
      return;
    }
    await startExport(variantIds, form, preset.id);
    notifyStarted(`プリセット「${preset.name}」`, variantIds.length, form.destDir);
  } catch (e) {
    actions.reportError(e, "書き出しを始められません");
  }
}
