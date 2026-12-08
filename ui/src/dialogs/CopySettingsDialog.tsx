// 写す項目を選んで現像設定をコピーするダイアログ（フィルムストリップの右クリックの「現像設定をコピー…」。DEV-30。
// Lightroom の「設定をコピー」と同じ）と、コピーした設定をそのまま貼り付ける操作（同じメニューの「現像設定を貼り付け」）。
//
// - コピーした設定と選んだ項目はクリップボード（appStore.clipboard の groups）に入れる。貼り付けは、項目を選んで
//   あればダイアログを出さずに写し、なければ（ショートカット・現像の画面の「設定をコピー」でコピーしたとき）貼り付けの
//   ダイアログを開く。
// - 選んだ項目はブラウザに保存して次に使う（貼り付けのダイアログの保存とは別にする）。
// - コピー元が現像中の写真なら、画面の最新の値（送信前を含む）をコピーする。動画には現像設定がないのでコピーしない。
// - 貼り付けは貼り付けのダイアログと同じく、コピー元の写真と動画を除き、現像中の写真が含まれていれば送信の列の
//   順序を保って、貼り付けた後にコアの状態を読み直す。処理バージョンは変えない（pasteLogic.ts の doc）。

import { useState } from "react";

import * as core from "../api/core";
import { toApiError } from "../api/errors";
import type { ErrorInfo, VariantId } from "../api/types";
import { Dialog } from "../components/Dialog";
import { actions, appStore } from "../state/app";
import { developStore, enqueue, reloadState } from "../state/develop";
import { searchCache } from "../state/search";
import { formatCount } from "./dialogFormat";
import { knownSummaries } from "./PasteSettingsDialog";
import {
  PASTE_GROUP_ITEMS,
  type PasteSelection,
  anySelected,
  describePasteReport,
  preparePasteTargets,
  restorePasteSelection,
  selectAllGroups,
  selectedCount,
  toSettingGroups,
} from "./pasteLogic";
import { ErrorBox } from "./parts";
import { loadStored, saveStored } from "./storage";

const STORE_KEY = "copy.groups";

export function CopySettingsDialog(props: { variantId: VariantId }) {
  const id = props.variantId;
  const [sel, setSel] = useState<PasteSelection>(() => restorePasteSelection(loadStored(STORE_KEY)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const name = searchCache.getLoadedById(id)?.file_name ?? `ID ${id}`;

  const update = (next: PasteSelection) => {
    setSel(next);
    saveStored(STORE_KEY, next);
  };

  const copy = async () => {
    if (!anySelected(sel)) return;
    setBusy(true);
    setError(null);
    try {
      if ((await actions.kindOf(id)) === "video") {
        setError({
          kind: "invalid_input",
          message: "動画には現像設定がないため、コピーできません",
          user_actionable: true,
          retryable: false,
          hint: "写真を右クリックしてコピーしてください",
        });
        return;
      }
      const d = developStore.get();
      const settings = d.variantId === id && d.settings ? d.settings : await core.copySettings(id);
      actions.setClipboard({ settings, from: id, groups: toSettingGroups(sel) });
      actions.closeDialog();
      actions.notify("info", `現像設定をコピーしました（${formatCount(selectedCount(sel))} 項目）`);
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="現像設定をコピー"
      width={520}
      onClose={actions.closeDialog}
      busy={busy}
      actions={
        <>
          <button className="btn" onClick={actions.closeDialog} disabled={busy}>
            キャンセル
          </button>
          <button className="btn primary" onClick={() => void copy()} disabled={busy || !anySelected(sel)}>
            {busy ? "コピー中…" : "コピー"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        コピー元: {name}
      </p>
      <div className="dlg-section">
        <h3>写す項目</h3>
        <div className="dlg-row">
          <button className="btn small" onClick={() => update(selectAllGroups(true))} disabled={busy}>
            すべて選ぶ
          </button>
          <button className="btn small" onClick={() => update(selectAllGroups(false))} disabled={busy}>
            すべて外す
          </button>
        </div>
        {PASTE_GROUP_ITEMS.map((item) => (
          <label key={item.key} className="dlg-check">
            <input
              type="checkbox"
              checked={sel[item.key]}
              disabled={busy}
              onChange={(e) => update({ ...sel, [item.key]: e.target.checked })}
            />
            <span>
              {item.label}
              <span className="desc">{item.detail}</span>
            </span>
          </label>
        ))}
        {!anySelected(sel) && <div className="dlg-field-error">項目を 1 つ以上選んでください</div>}
      </div>
      <div className="dlg-note">
        貼り付けると、選んだ項目だけを写します（フィルムストリップの右クリックの「現像設定を貼り付け」・
        Ctrl / ⌘ + Shift + V）。
      </div>
      <ErrorBox error={error} title="コピーできません" />
    </Dialog>
  );
}

/**
 * 現像中の写真へ貼り付けている途中の数（続けて貼り付けたとき、先に終わった貼り付けが、残りの読み直しの前に編集を
 * 再開しないように数える。0 に戻ったときだけ state/develop.ts の pasting を外す）。
 */
let developingPastes = 0;

/**
 * コピーした設定を `targets` に貼り付ける。コピーのダイアログで項目を選んでいれば、その項目をそのまま写す（ダイアログを
 * 出さない）。選んでいなければ貼り付けのダイアログを開く。
 */
export async function pasteFromClipboard(targets: VariantId[]): Promise<void> {
  const clip = appStore.get().clipboard;
  if (!clip) {
    actions.notify("info", "先に現像設定をコピーしてください");
    return;
  }
  if (targets.length === 0) return;
  if (!clip.groups) {
    actions.openDialog({ kind: "paste_settings", targets });
    return;
  }
  const groups = clip.groups;
  const prepared = preparePasteTargets(targets, clip.from, knownSummaries());
  if (prepared.ids.length === 0) {
    actions.notify("info", "貼り付け先の写真がありません（コピー元の写真と動画は除きます）");
    return;
  }
  const ids = prepared.ids;
  const developing = developStore.get().variantId;
  const includesDeveloping = developing !== null && ids.includes(developing);
  // 現像中の写真に貼り付けるなら、読み直すまで編集を止める（貼り付ける前の値から作った設定で上書きしないように。
  // state/develop.ts の pasting）。送信待ちの編集は enqueue が先に送る。
  if (includesDeveloping) {
    developingPastes += 1;
    developStore.set({ pasting: true });
  }
  try {
    let report = { count: 0, upgraded: 0, needs_upgrade: 0 };
    let failure: unknown = null;
    // 失敗は列の外で扱う（列の中で投げると、現像の画面のエラーとして出てしまう）。
    const run = async () => {
      try {
        report = await core.pasteSettings(clip.settings, ids, groups, "keep");
      } catch (e) {
        failure = e;
      }
    };
    if (includesDeveloping) await enqueue(run);
    else await run();
    if (failure !== null) throw failure;
    if (includesDeveloping) await reloadState();
    const done = describePasteReport(report, clip.settings.process_version ?? 1);
    actions.notify("success", done.message);
    if (done.warning !== null) actions.notify("warning", done.warning);
  } catch (e) {
    actions.reportError(e, "現像設定を貼り付けられません");
  } finally {
    if (includesDeveloping) {
      developingPastes -= 1;
      if (developingPastes === 0) developStore.set({ pasting: false });
    }
  }
}
