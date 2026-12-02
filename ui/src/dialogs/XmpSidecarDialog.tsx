// XMP サイドカーの書き出し・読み込み（FILE-06）のダイアログ（写真の右クリックのメニュー「ファイル」）。
//
// - 書き出し: 元のファイルの隣に「名前.xmp」を書く（評価・カラーラベル・キーワード・説明のメタデータ。現像設定は
//   書かない）。既にあれば飛ばす（「置き換える」を選ぶと、元のサイドカーを「名前.xmp.bak」に残してから書く）。
// - 読み込み: サイドカーに書かれている項目だけをカタログに入れる（書かれていない項目は変えない）。
// - 結果（書いた数・飛ばした数・失敗した写真）はダイアログに残して見せる。

import { useMemo, useState } from "react";

import * as core from "../api/core";
import { toApiError } from "../api/errors";
import type { ErrorInfo, SidecarFailure, VariantId } from "../api/types";
import { Dialog } from "../components/Dialog";
import { actions } from "../state/app";
import { formatCount } from "./dialogFormat";
import { ErrorBox } from "./parts";
import { describeSidecarRead, describeSidecarWrite } from "./xmpSidecarLogic";

export function XmpSidecarDialog(props: { mode: "write" | "read"; targets: VariantId[] }) {
  const write = props.mode === "write";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [done, setDone] = useState<{ lines: string[]; failed: SidecarFailure[] } | null>(null);
  const ids = useMemo(() => [...new Set(props.targets)], [props.targets]);

  const ok = async () => {
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      if (write) {
        const r = await core.writeXmpSidecars(ids, overwrite);
        setDone({ lines: describeSidecarWrite(r), failed: r.failed });
      } else {
        const r = await core.readXmpSidecars(ids);
        setDone({ lines: describeSidecarRead(r), failed: r.failed });
      }
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  const title = `XMP サイドカーを${write ? "書き出す" : "読み込む"}（${formatCount(ids.length)} 枚）`;
  return (
    <Dialog
      title={title}
      width={540}
      onClose={actions.closeDialog}
      busy={busy}
      actions={
        done ? (
          <button className="btn primary" onClick={actions.closeDialog}>
            閉じる
          </button>
        ) : (
          <>
            <button className="btn" onClick={actions.closeDialog} disabled={busy}>
              キャンセル
            </button>
            <button className="btn primary" onClick={() => void ok()} disabled={busy || ids.length === 0}>
              {busy ? "処理中…" : write ? "書き出す" : "読み込む"}
            </button>
          </>
        )
      }
    >
      {done ? (
        <>
          {done.lines.map((l) => (
            <p key={l} style={{ margin: "0 0 6px" }}>
              {l}
            </p>
          ))}
          {done.failed.length > 0 && (
            <div className="dlg-note" role="alert">
              {done.failed.slice(0, 20).map((f) => (
                <div key={f.variant_id}>{`${f.name || `写真 ${f.variant_id}`}: ${f.message}`}</div>
              ))}
              {done.failed.length > 20 && <div>{`ほか ${formatCount(done.failed.length - 20)} 件`}</div>}
            </div>
          )}
        </>
      ) : write ? (
        <>
          <p style={{ marginTop: 0 }}>
            選んだ写真の元のファイルの隣に、同じ名前の「.xmp」ファイルを書きます（評価・カラーラベル・キーワード・
            タイトルや著作権などの説明）。元のファイルは変えません。
          </p>
          <label className="dlg-check">
            <input type="checkbox" checked={overwrite} disabled={busy} onChange={(e) => setOverwrite(e.target.checked)} />
            既にある .xmp を置き換える（元のものは「.xmp.bak」に残します）
          </label>
          <div className="dlg-note">
            現像設定は書きません（他のソフトの現像設定とは互換がありません）。フラグ（採用 / 不採用）も書きません。
            既にある .xmp には他のソフトの現像設定が入っていることがあるので、置き換える前に控えを取ることを
            おすすめします。他のソフトでの読み込みは保証しません。
          </div>
        </>
      ) : (
        <>
          <p style={{ marginTop: 0 }}>
            選んだ写真の元のファイルの隣にある「.xmp」ファイルを読み、書かれている項目をカタログに入れます（評価・
            カラーラベル・キーワード・タイトルや著作権などの説明）。
          </p>
          <div className="dlg-note">
            書かれている項目は今の値を置き換えます（キーワードは足すだけで、外しません）。書かれていない項目は
            変えません。評価 −1（却下）は不採用のフラグにします。他のソフトの現像設定は読みません。
            この操作はまとめて取り消せないので、大事なカタログは先にバックアップを取ることをおすすめします。
          </div>
        </>
      )}
      <ErrorBox error={error} />
    </Dialog>
  );
}
