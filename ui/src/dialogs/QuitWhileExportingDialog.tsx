// 書き出しの途中に終了しようとしたとき（ウィンドウの閉じるボタン・Alt+F4・macOS の ⌘Q）の確認。
// 終了すると、コアがカタログを閉じるときに実行中の書き出しを取り消す（書き終えたファイルは残り、書きかけの
// ファイルは残らない。書き出しは一時ファイルに書いてから名前を変えるため）。

import { useState } from "react";

import { Dialog } from "../components/Dialog";
import { actions, useApp } from "../state/app";
import { quitConfirmed, runningExports } from "./catalogActions";

export function QuitWhileExportingDialog() {
  const exporting = useApp((s) => runningExports(s.jobs), sameJobs);
  const [busy, setBusy] = useState(false);

  const quit = async () => {
    setBusy(true);
    actions.closeDialog();
    await quitConfirmed();
  };

  return (
    <Dialog
      title="書き出しの途中です"
      width={480}
      onClose={() => actions.closeDialog()}
      busy={busy}
      actions={
        <>
          <button className="btn primary" onClick={() => actions.closeDialog()} disabled={busy} autoFocus>
            終了しない
          </button>
          <button className="btn danger" onClick={() => void quit()} disabled={busy}>
            書き出しを取り消して終了
          </button>
        </>
      }
    >
      {exporting.length > 0 ? (
        <>
          <p>終了すると、書き出しを取り消します。書き出し終えたファイルは残ります。</p>
          <ul className="hint" style={{ paddingLeft: 18 }}>
            {exporting.map((j) => (
              <li key={j.jobId}>
                {j.label}（{j.done} / {j.total}）
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>書き出しは終わりました。</p>
      )}
    </Dialog>
  );
}

/** 表示が変わらなければ描き直さない（ジョブの進み具合が変わったときだけ）。 */
function sameJobs(a: ReturnType<typeof runningExports>, b: ReturnType<typeof runningExports>): boolean {
  return (
    a.length === b.length &&
    a.every((j, i) => j.jobId === b[i].jobId && j.done === b[i].done && j.total === b[i].total)
  );
}
