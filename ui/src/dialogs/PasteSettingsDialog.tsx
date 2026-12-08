// 現像設定の貼り付け（一括適用。DEV-30）のダイアログ: コピーした設定のうち、選んだ項目を選んだ写真へ写す。
// 処理バージョンをまとめて更新するダイアログ（DATA-09。写真の右クリックのメニュー）と、現像設定をまとめて
// 初期化するダイアログ（同じメニューの「現像設定をすべてリセット…」）も置く。
//
// 選んだ項目はブラウザに保存して次に使う。現像中の写真が貼り付け先に入っていれば、現像の送信の列に入れて
// 順序を保ち（送信待ちの値で上書きしない）、貼り付けた後にコアの状態を読み直す。貼り付けは貼り付け先の処理
// バージョンを変えない（「処理バージョンが古い写真は更新する」を選んだときだけ上げる。pasteLogic.ts の doc）。

import { useMemo, useState } from "react";

import * as core from "../api/core";
import { toApiError } from "../api/errors";
import type { ErrorInfo, VariantId } from "../api/types";
import { Dialog } from "../components/Dialog";
import { actions, appStore, useApp } from "../state/app";
import { developStore, enqueue, reloadState } from "../state/develop";
import { formatCount } from "./dialogFormat";
import { loadedSummaries } from "./loadedItems";
import {
  type LoadedItem,
  PASTE_GROUP_ITEMS,
  type PasteSelection,
  anySelected,
  canOfferProcessUpgrade,
  describeDevelopReset,
  describePasteReport,
  describeProcessUpgrade,
  preparePasteTargets,
  processUpgradeOption,
  restorePasteSelection,
  toSettingGroups,
} from "./pasteLogic";
import { ErrorBox } from "./parts";
import { loadStored, saveStored } from "./storage";

const STORE_KEY = "paste.groups";

/** 種類・名前の分かる写真（選んだ写真の概要、読み込み済みの検索結果の順）。 */
export function* knownSummaries(): Generator<LoadedItem> {
  yield* actions.selectedSummaries();
  yield* loadedSummaries();
}

export function PasteSettingsDialog(props: { targets: VariantId[] }) {
  const clipboard = useApp((s) => s.clipboard);
  // コピーのダイアログで項目を選んでコピーしていれば、その項目から始める。
  const [sel, setSel] = useState<PasteSelection>(() =>
    restorePasteSelection(appStore.get().clipboard?.groups ?? loadStored(STORE_KEY)),
  );
  // 処理バージョンを上げるか（DATA-09 の明示的な更新。既定はオフで、保存しない）。
  const [upgrade, setUpgrade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);

  // 選んだ写真の概要（選んだときの項目）と読み込み済みの検索結果を 1 回だけ見て、動画とコピー元を調べる（開いた
  // ときの内容で決める）。検索結果のページは上限で捨てるので、選んだ写真の種類は選んだときの項目で確かめる。
  const prepared = useMemo(
    () => preparePasteTargets(props.targets, clipboard?.from ?? null, knownSummaries()),
    [props.targets, clipboard],
  );
  const source = prepared.source;
  const sourceName = clipboard ? (source?.file_name ?? `ID ${clipboard.from}`) : null;
  // 動画には現像設定がない（コピーしても既定の設定になる）ので、貼り付けない。
  const sourceIsVideo = source?.kind === "video";
  const sourceVersion = clipboard?.settings.process_version ?? 1;
  const offerUpgrade = canOfferProcessUpgrade(sourceVersion);

  const toggle = (key: keyof PasteSelection, v: boolean) => {
    const next = { ...sel, [key]: v };
    setSel(next);
    saveStored(STORE_KEY, next);
  };

  const paste = async () => {
    if (!clipboard || sourceIsVideo || prepared.ids.length === 0 || !anySelected(sel)) return;
    setBusy(true);
    setError(null);
    const groups = toSettingGroups(sel);
    const ids = prepared.ids;
    const developing = developStore.get().variantId;
    const includesDeveloping = developing !== null && ids.includes(developing);
    try {
      let report = { count: 0, upgraded: 0, needs_upgrade: 0 };
      let failure: unknown = null;
      const version = offerUpgrade && upgrade ? "upgrade" : "keep";
      // 失敗は列の外で扱う（列の中で投げると、現像の画面のエラーとして出てしまう）。
      const run = async () => {
        try {
          report = await core.pasteSettings(clipboard.settings, ids, groups, version);
        } catch (e) {
          failure = e;
        }
      };
      // 現像中の写真が含まれていれば、送信の列の順序を保つ（送信待ちの値が後から上書きしないように）。
      if (includesDeveloping) await enqueue(run);
      else await run();
      if (failure !== null) throw failure;
      if (includesDeveloping) await reloadState();
      actions.closeDialog();
      const done = describePasteReport(report, sourceVersion);
      actions.notify("success", done.message);
      if (done.warning !== null) actions.notify("warning", done.warning);
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  const notes: string[] = [];
  if (prepared.skippedSource) notes.push("コピー元の写真は除きます。");
  if (prepared.skippedVideos > 0) {
    notes.push(`動画 ${formatCount(prepared.skippedVideos)} 本は除きます（動画には現像設定を保存しません）。`);
  }

  return (
    <Dialog
      title={`現像設定を貼り付け（${formatCount(prepared.ids.length)} 枚）`}
      width={520}
      onClose={actions.closeDialog}
      busy={busy}
      actions={
        <>
          <button className="btn" onClick={actions.closeDialog} disabled={busy}>
            キャンセル
          </button>
          <button
            className="btn primary"
            onClick={() => void paste()}
            disabled={busy || !clipboard || sourceIsVideo || prepared.ids.length === 0 || !anySelected(sel)}
          >
            {busy ? "貼り付け中…" : "貼り付ける"}
          </button>
        </>
      }
    >
      {!clipboard ? (
        <div className="dlg-warn">先に現像設定をコピーしてください（写真を選んで Ctrl / ⌘ + Shift + C）。</div>
      ) : (
        <>
          <p className="muted" style={{ marginTop: 0 }}>
            コピー元: {sourceName}
          </p>
          {sourceIsVideo && (
            <div className="dlg-warn">
              コピー元は動画です。動画には現像設定がないため貼り付けられません。写真を選んで、もう一度コピーしてください。
            </div>
          )}
          <div className="dlg-section">
            <h3>写す項目</h3>
            {PASTE_GROUP_ITEMS.map((item) => (
              <label key={item.key} className="dlg-check">
                <input
                  type="checkbox"
                  checked={sel[item.key]}
                  disabled={busy}
                  onChange={(e) => toggle(item.key, e.target.checked)}
                />
                <span>
                  {item.label}
                  <span className="desc">{item.detail}</span>
                </span>
              </label>
            ))}
            {!anySelected(sel) && <div className="dlg-field-error">項目を 1 つ以上選んでください</div>}
          </div>
          {offerUpgrade && (
            <div className="dlg-section">
              <h3>処理バージョン</h3>
              <label className="dlg-check">
                <input
                  type="checkbox"
                  checked={upgrade}
                  disabled={busy}
                  onChange={(e) => setUpgrade(e.target.checked)}
                />
                <span>
                  {processUpgradeOption(sourceVersion).label}
                  <span className="desc">{processUpgradeOption(sourceVersion).detail}</span>
                </span>
              </label>
            </div>
          )}
          {notes.length > 0 && <div className="dlg-note">{notes.join("\n")}</div>}
          {prepared.ids.length === 0 && <div className="dlg-warn">貼り付け先の写真がありません。</div>}
          <div className="dlg-note">
            それぞれの写真の履歴に 1 件記録します（現像の画面の履歴から元に戻せます）。元のファイルは変更しません。
          </div>
        </>
      )}
      <ErrorBox error={error} title="貼り付けられません" />
    </Dialog>
  );
}

/**
 * 選んだ写真の処理バージョンをまとめて最新に更新するダイアログ（DATA-09。写真の右クリックのメニューの
 * 「処理バージョンを最新に更新…」）。すでに最新の写真・動画はコアが飛ばす。現像中の写真が含まれていれば、
 * 貼り付けと同じく現像の送信の列に入れて順序を保ち、更新した後にコアの状態を読み直す。
 */
export function UpgradeProcessDialog(props: { targets: VariantId[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const ids = useMemo(() => [...new Set(props.targets)], [props.targets]);

  const ok = async () => {
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    const developing = developStore.get().variantId;
    const includesDeveloping = developing !== null && ids.includes(developing);
    try {
      let updated = 0;
      let failure: unknown = null;
      const run = async () => {
        try {
          updated = await core.upgradeProcessVersions(ids);
        } catch (e) {
          failure = e;
        }
      };
      if (includesDeveloping) await enqueue(run);
      else await run();
      if (failure !== null) throw failure;
      if (includesDeveloping) await reloadState();
      actions.closeDialog();
      const done = describeProcessUpgrade(updated, ids.length);
      actions.notify(done.level, done.message);
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={`処理バージョンを最新に更新（${formatCount(ids.length)} 枚）`}
      width={520}
      onClose={actions.closeDialog}
      busy={busy}
      actions={
        <>
          <button className="btn" onClick={actions.closeDialog} disabled={busy}>
            キャンセル
          </button>
          <button className="btn primary" onClick={() => void ok()} disabled={busy || ids.length === 0}>
            {busy ? "更新中…" : "更新する"}
          </button>
        </>
      }
    >
      <p style={{ marginTop: 0 }}>
        選んだ写真の処理バージョンを、このアプリの最新に更新します。すでに最新の写真と動画はそのままです。
      </p>
      <div className="dlg-note">
        処理バージョン 2 から、レンズ補正・ハイライト復元・ノイズ軽減・カメラプロファイル・ルック・カラーミキサー・
        カラーグレーディング・白黒・テクスチャ・明瞭度・かすみの除去・シャープ・効果・マスク（部分補正）が使えます。
        これらを使っていない写真の見え方は変わりません。処理バージョン 1 のときに使われていなかった値がある写真（貼り付けたレンズ補正など）は、見え方が
        変わります。ほかの設定は変えません。
      </div>
      <div className="dlg-note">
        それぞれの写真の履歴に 1 件（「処理バージョンを 2 に更新」など）記録します（現像の画面の履歴から元に戻せます）。
        元のファイルは変更しません。
      </div>
      <ErrorBox error={error} title="更新できません" />
    </Dialog>
  );
}

/**
 * 選んだ写真の現像設定をまとめて初期化するダイアログ（写真の右クリックのメニューの「現像設定をすべてリセット…」）。
 * 現像の画面の「すべてリセット」と同じく、処理バージョンは保つ。すでに既定の写真・動画はコアが飛ばす。現像中の
 * 写真が含まれていれば、送信の列に入れて順序を保ち、初期化した後にコアの状態を読み直す。
 */
export function ResetDevelopDialog(props: { targets: VariantId[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const ids = useMemo(() => [...new Set(props.targets)], [props.targets]);

  const ok = async () => {
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    const developing = developStore.get().variantId;
    const includesDeveloping = developing !== null && ids.includes(developing);
    try {
      let reset = 0;
      let failure: unknown = null;
      const run = async () => {
        try {
          reset = await core.resetDevelopSettings(ids);
        } catch (e) {
          failure = e;
        }
      };
      if (includesDeveloping) await enqueue(run);
      else await run();
      if (failure !== null) throw failure;
      if (includesDeveloping) await reloadState();
      actions.closeDialog();
      const done = describeDevelopReset(reset, ids.length);
      actions.notify(done.level, done.message);
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={`現像設定をすべてリセット（${formatCount(ids.length)} 枚）`}
      width={520}
      onClose={actions.closeDialog}
      busy={busy}
      actions={
        <>
          <button className="btn" onClick={actions.closeDialog} disabled={busy}>
            キャンセル
          </button>
          <button className="btn primary" onClick={() => void ok()} disabled={busy || ids.length === 0}>
            {busy ? "リセット中…" : "リセットする"}
          </button>
        </>
      }
    >
      <p style={{ marginTop: 0 }}>
        {"選んだ写真の現像設定を、取り込んだときの状態に戻します。切り抜き・マスク・スポット修正を含むすべての調整を" +
          "元に戻します（現像の画面の「すべてリセット」と同じ）。処理バージョンは変えません。"}
      </p>
      <div className="dlg-note">
        {"それぞれの写真の履歴に「すべてリセット」を 1 件記録します（現像の画面の履歴から元に戻せます）。" +
          "調整していない写真と動画はそのままです。元のファイルは変更しません。"}
      </div>
      <ErrorBox error={error} title="リセットできません" />
    </Dialog>
  );
}
