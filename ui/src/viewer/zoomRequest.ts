// グリッドの Z（表示中の写真を、ルーペの等倍表示で開く。Lightroom と同じ）の受け渡し。
//
// グリッドが「この写真を等倍で開く」と頼み、ルーペの写真の面（Loupe.tsx の PhotoView）が、出たときに受け取って
// 等倍にする。頼みは 1 回だけ使える（受け取ったら消す。ほかの写真へ移ってすぐ戻ったときに、もう一度等倍に
// しない）。短い間だけ有効（ZOOM_REQUEST_MS。その間に開かなければ忘れる。後でその写真をルーペで開いたときに、
// 勝手に等倍にしないため）。

import type { VariantId } from "../api/types";

/** 頼みが有効な時間（ミリ秒。**仮置き**: 1000）。 */
export const ZOOM_REQUEST_MS = 1000;

let request: { id: VariantId; at: number } | null = null;

/** 写真 `id` を等倍で開くように頼む。 */
export function requestLoupeZoom(id: VariantId, now = performance.now()): void {
  request = { id, at: now };
}

/**
 * 写真 `id` を等倍で開く頼みを受け取る（頼まれていて、有効な時間の中なら true。受け取ったら消す）。ほかの写真の
 * 頼みは残す。
 */
export function takeLoupeZoomRequest(id: VariantId, now = performance.now()): boolean {
  if (request === null || request.id !== id) return false;
  const valid = now - request.at <= ZOOM_REQUEST_MS;
  request = null;
  return valid;
}

/** 頼みを忘れる。 */
export function clearLoupeZoomRequest(): void {
  request = null;
}
