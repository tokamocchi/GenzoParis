// 外部エディタで編集（FILE-05）のダイアログ（写真の右クリックのメニュー「ファイル」）。
//
// - 「作って開く」で、今の現像設定の 16bit TIFF（元の名前-edit.tif）を元のファイルの隣に作り、カタログに取り込み、
//   OS の既定のアプリで開く（どのアプリで開くかは OS の設定。アプリの指定は持たない）。
// - 元のファイルは変えない。同じ名前のファイルがあれば連番を付ける（置き換えない）。
// - 作るところまで済んで開くのに失敗したときは、作ったファイルの名前を見せて、もう一度開けるようにする。

import { useState } from "react";

import * as appApi from "../api/app";
import * as core from "../api/core";
import { toApiError } from "../api/errors";
import type { ErrorInfo, ExternalEdit, VariantId } from "../api/types";
import { Dialog } from "../components/Dialog";
import { actions } from "../state/app";
import { ErrorBox } from "./parts";

export function ExternalEditDialog(props: { variantId: VariantId }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [made, setMade] = useState<ExternalEdit | null>(null);
  const [opened, setOpened] = useState(false);

  const open = async (edit: ExternalEdit) => {
    try {
      await appApi.openVariantFile(edit.variant_id);
      setOpened(true);
    } catch (e) {
      setError(toApiError(e).info);
    }
  };

  const ok = async () => {
    setBusy(true);
    setError(null);
    try {
      const edit = made ?? (await core.prepareExternalEdit(props.variantId));
      setMade(edit);
      await open(edit);
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="外部エディタで編集"
      width={520}
      onClose={actions.closeDialog}
      busy={busy}
      actions={
        opened ? (
          <button className="btn primary" onClick={actions.closeDialog}>
            閉じる
          </button>
        ) : (
          <>
            <button className="btn" onClick={actions.closeDialog} disabled={busy}>
              {made ? "閉じる" : "キャンセル"}
            </button>
            <button className="btn primary" onClick={() => void ok()} disabled={busy}>
              {busy ? "処理中…" : made ? "もう一度開く" : "作って開く"}
            </button>
          </>
        )
      }
    >
      {made ? (
        <>
          <p style={{ marginTop: 0 }}>
            「{made.file_name}」を元のファイルの隣に作り、カタログに取り込みました。
            {opened ? "OS の既定のアプリで開きました。" : ""}
          </p>
          <div className="dlg-note">
            外部のアプリで上書き保存すると、このファイルの中身が変わります。保存した後は、フォルダを取り込み直すと
            サムネイルとプレビューが新しくなります。
          </div>
        </>
      ) : (
        <>
          <p style={{ marginTop: 0 }}>
            今の現像設定を当てた 16bit TIFF（元の名前に「-edit」を付けたもの）を元のファイルの隣に作り、カタログに
            取り込んでから、OS の既定のアプリで開きます。元のファイルは変えません。
          </p>
          <div className="dlg-note">
            開くアプリは OS の設定（TIFF の既定のアプリ）で決まります。16bit TIFF は大きなファイルになるので、
            保存先の空き容量に気を付けてください。
          </div>
        </>
      )}
      <ErrorBox error={error} />
    </Dialog>
  );
}
