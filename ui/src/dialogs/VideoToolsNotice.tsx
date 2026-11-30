// 取り込みの画面の、FFmpeg（ffmpeg・ffprobe）が見つからないときの案内（決定事項ログ No.62。FFmpeg は同梱しない）。
//
// 取り込む一覧に動画があるときだけ出す（写真だけなら FFmpeg は要らない）。FFmpeg の公式サイトのダウンロードの
// ページ（既定のブラウザで開く。開けるのはこのページだけ。open_ffmpeg_download）と、次の 2 つの操作を出す。
// - 「入ったか確かめる」: 設定のフォルダ（なければ PATH と既定の場所）で探し直す。見つかっても、今開いている
//   カタログは開いたときに見つけたものを使う（crates/genzo-app/src/state.rs）ので、アプリの再起動を促す。
// - 「フォルダを指定…」: 選んだフォルダに ffmpeg・ffprobe の両方があるときだけ、設定の「一般」と同じ設定
//   （ffmpeg_dir）に保存する。なければ保存しない。
// 設定のダイアログを開くと取り込みのダイアログ（選別の内容）が閉じるので、ここで済むようにしている。

import { useState } from "react";

import * as app from "../api/app";
import { toApiError } from "../api/errors";
import type { ExternalTools } from "../api/types";
import { Icon } from "../components/Icon";
import { actions, appStore, useApp } from "../state/app";
import { videoToolsWarning } from "./importLogic";
import { chooseFolder } from "./native";

type CheckResult = { ok: boolean; text: string };

/** 「FFmpeg の公式サイトを開く」で開くページ（表示用。開くのはアプリの open_ffmpeg_download が決めたページ）。 */
const FFMPEG_SITE = "https://ffmpeg.org/download.html";

function describe(found: ExternalTools): CheckResult {
  if (found.ffmpeg && found.ffprobe) {
    return {
      ok: true,
      text: `見つかりました（${found.ffmpeg}）。アプリを再起動すると、動画のサムネイルと情報を読みます。この一覧の動画は、再起動の後にフォルダを取り込み直すと読みます。`,
    };
  }
  const missing = [!found.ffmpeg && "ffmpeg", !found.ffprobe && "ffprobe"].filter(Boolean).join("・");
  return { ok: false, text: `まだ見つかりません（${missing}）。` };
}

export function VideoToolsNotice(props: { videos: number }) {
  const tools = useApp((s) => s.catalog?.tools ?? null);
  const status = useApp((s) => s.status);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CheckResult | null>(null);

  const warning = videoToolsWarning(tools);
  if (!warning || props.videos === 0 || hidden || !status) return null;
  const savedDir = status.settings.ffmpeg_dir ?? null;

  const run = async (f: () => Promise<CheckResult | null>) => {
    setBusy(true);
    try {
      const r = await f();
      if (r) setResult(r);
    } catch (e) {
      setResult({ ok: false, text: toApiError(e).info.message });
    } finally {
      setBusy(false);
    }
  };

  const check = () => run(async () => describe(await app.locateTools(savedDir)));

  const chooseDir = () =>
    run(async () => {
      const dir = await chooseFolder("ffmpeg・ffprobe のあるフォルダを選ぶ", savedDir);
      if (!dir) return null;
      const found = await app.locateTools(dir);
      if (!found.ffmpeg || !found.ffprobe) {
        return { ok: false, text: `${describe(found).text}このフォルダには ffmpeg と ffprobe の両方がないため、保存していません。` };
      }
      const cur = appStore.get().status;
      if (!cur) return null;
      const settings = await app.updateAppSettings({
        ffmpeg_dir: dir,
        gpu: cur.settings.gpu,
        backup_on_close: cur.settings.backup_on_close,
      });
      actions.setStatus({ ...cur, settings, tools: found });
      return { ok: true, text: `フォルダを設定に保存しました。${describe(found).text}` };
    });

  const openSite = () =>
    run(async () => {
      await app.openFfmpegDownload();
      return null;
    });

  return (
    <div className="imp-tools-notice" role="status">
      <div className="imp-tools-head">
        <Icon name="alert" />
        <strong>動画 {props.videos.toLocaleString("ja-JP")} 件のサムネイルと情報を読むには、FFmpeg が必要です</strong>
        <button type="button" className="btn small ghost" onClick={() => setHidden(true)} title="この案内を閉じる">
          閉じる
        </button>
      </div>
      <p>
        {warning}FFmpeg はアプリに同梱していません。このまま取り込むこともできます（あとで FFmpeg を入れて、
        取り込み直すと読みます）。
      </p>
      <div className="imp-tools-cmd">
        <button type="button" className="btn small" onClick={() => void openSite()} disabled={busy}>
          FFmpeg の公式サイトを開く
        </button>
        <span className="hint mono">{FFMPEG_SITE}</span>
      </div>
      <p className="hint">公式サイトの案内に従って ffmpeg と ffprobe を入れたら「入ったか確かめる」を押し、見つかったらアプリを再起動してください。</p>
      <div className="dlg-row">
        <button type="button" className="btn small" onClick={() => void check()} disabled={busy}>
          入ったか確かめる
        </button>
        <button type="button" className="btn small" onClick={() => void chooseDir()} disabled={busy}>
          フォルダを指定…
        </button>
      </div>
      {result && <div className={result.ok ? "dlg-note" : "dlg-warn"}>{result.text}</div>}
    </div>
  );
}
