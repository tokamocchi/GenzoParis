// クリップボードへ文字を写す（右クリックのメニューの「ファイル名をコピー」「値をコピー」など）。

import { actions } from "../state/app";

/** `text` をクリップボードに写し、「`what`をコピーしました」と知らせる（書けなければ知らせる）。 */
export async function copyText(text: string, what: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard) throw new Error("クリップボードを使えません");
    await navigator.clipboard.writeText(text);
    actions.notify("info", `${what}をコピーしました`);
    return true;
  } catch {
    actions.notify("warning", `${what}をコピーできません`);
    return false;
  }
}
