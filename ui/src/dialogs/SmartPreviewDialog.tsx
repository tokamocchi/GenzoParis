// スマートプレビュー（PRV-05）を作る・消すダイアログ（写真の右クリックのメニュー「ファイル」）。
//
// - 作る: 選んだ写真を 1 枚ずつコアに頼み、進み具合を見せる（途中でやめられる。作った分は残る）。元のファイルが要る。
// - 消す: 選んだ写真のスマートプレビューを消す（元のファイル・現像設定は変えない）。
// - 開いたときに、選んだ写真のうち既にあるものの数と大きさを見せる。

import { useEffect, useMemo, useRef, useState } from "react";

import * as core from "../api/core";
import { toApiError } from "../api/errors";
import type { ErrorInfo, SmartPreviewFailure, VariantId } from "../api/types";
import { Dialog } from "../components/Dialog";
import { formatBytes } from "../format";
import { actions } from "../state/app";
import { formatCount } from "./dialogFormat";
import { ErrorBox } from "./parts";
import {
  addBuildReport,
  describeSmartPreviewBuild,
  describeSmartPreviewDiscard,
  EMPTY_BUILD_REPORT,
  failureLine,
} from "./smartPreviewLogic";

export function SmartPreviewDialog(props: { mode: "build" | "discard"; targets: VariantId[] }) {
  const build = props.mode === "build";
  const ids = useMemo(() => [...new Set(props.targets)], [props.targets]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [existing, setExisting] = useState<{ count: number; bytes: number } | null>(null);
  const [done, setDone] = useState<{ lines: string[]; failed: SmartPreviewFailure[] } | null>(null);
  const stop = useRef(false);

  useEffect(() => {
    let alive = true;
    core
      .smartPreviewStatus(ids)
      .then((items) => {
        if (!alive) return;
        const have = items.filter((i) => i.exists);
        setExisting({ count: have.length, bytes: have.reduce((a, i) => a + i.bytes, 0) });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop.current = true;
    };
  }, [ids]);

  const ok = async () => {
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    stop.current = false;
    try {
      if (!build) {
        setDone({ lines: [describeSmartPreviewDiscard(await core.discardSmartPreviews(ids))], failed: [] });
        return;
      }
      let report = EMPTY_BUILD_REPORT;
      let i = 0;
      for (; i < ids.length && !stop.current; i++) {
        setProgress(i);
        report = addBuildReport(report, await core.buildSmartPreviews([ids[i]]));
      }
      setDone({ lines: describeSmartPreviewBuild(report, ids.length - i), failed: report.failed });
    } catch (e) {
      setError(toApiError(e).info);
    } finally {
      setBusy(false);
    }
  };

  const title = `スマートプレビューを${build ? "作る" : "消す"}（${formatCount(ids.length)} 枚）`;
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
        ) : busy && build ? (
          <button className="btn" onClick={() => (stop.current = true)}>
            やめる
          </button>
        ) : (
          <>
            <button className="btn" onClick={actions.closeDialog} disabled={busy}>
              キャンセル
            </button>
            <button className="btn primary" onClick={() => void ok()} disabled={busy || ids.length === 0}>
              {busy ? "処理中…" : build ? "作る" : "消す"}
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
                <div key={f.variant_id}>{failureLine(f)}</div>
              ))}
              {done.failed.length > 20 && <div>{`ほか ${formatCount(done.failed.length - 20)} 件`}</div>}
            </div>
          )}
        </>
      ) : busy && build ? (
        <p style={{ marginTop: 0 }}>{`作っています…（${formatCount(progress + 1)} / ${formatCount(ids.length)} 枚）`}</p>
      ) : build ? (
        <>
          <p style={{ marginTop: 0 }}>
            元のファイルがつながっていなくても現像できるように、選んだ写真の縮小した中間の画像（長辺 2,560
            px まで）をアプリのデータのフォルダに作ります。元のファイルは変えません。
          </p>
          <div className="dlg-note">
            スマートプレビューで現像している間は、ホワイトバランス・ノイズ軽減・カメラプロファイルなどのセンサー処理の
            設定は、作ったときの値のまま表示します（変えた値は保存され、元のファイルがつながると反映されます）。
            書き出しには元のファイルが要ります。1 枚あたり数 MB〜数十 MB のディスクを使います。
          </div>
        </>
      ) : (
        <p style={{ marginTop: 0 }}>
          選んだ写真のスマートプレビューを消します。元のファイルと現像設定は変えません。消した後は、元のファイルが
          つながっていない間は現像できません。
        </p>
      )}
      {!done && existing && existing.count > 0 && (
        <p className="hint" style={{ marginBottom: 0 }}>
          {`選んだ写真のうち ${formatCount(existing.count)} 枚には既にあります（合計 ${formatBytes(existing.bytes)}）。`}
          {build ? "作り直します。" : ""}
        </p>
      )}
      <ErrorBox error={error} />
    </Dialog>
  );
}
