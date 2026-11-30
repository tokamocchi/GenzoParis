import { describe, expect, it } from "vitest";

import { ZOOM_REQUEST_MS, clearLoupeZoomRequest, requestLoupeZoom, takeLoupeZoomRequest } from "./zoomRequest";

describe("グリッドの Z（ルーペを等倍で開く頼み）", () => {
  it("頼んだ写真だけが受け取れ、受け取れるのは 1 回だけ", () => {
    requestLoupeZoom(7, 1000);
    expect(takeLoupeZoomRequest(8, 1000)).toBe(false);
    expect(takeLoupeZoomRequest(7, 1000 + ZOOM_REQUEST_MS)).toBe(true);
    // ほかの写真へ移ってすぐ戻っても、もう等倍にしない。
    expect(takeLoupeZoomRequest(7, 1001)).toBe(false);
  });

  it("有効な時間を過ぎた頼みは受け取れない", () => {
    requestLoupeZoom(7, 1000);
    expect(takeLoupeZoomRequest(7, 1001 + ZOOM_REQUEST_MS)).toBe(false);
  });

  it("忘れたら頼まれていない", () => {
    requestLoupeZoom(7, 1000);
    clearLoupeZoomRequest();
    expect(takeLoupeZoomRequest(7, 1000)).toBe(false);
  });
});
