import { describe, expect, it } from "vitest";

import { ZOOM_REQUEST_MS, clearLoupeZoomRequest, loupeZoomRequested, requestLoupeZoom } from "./zoomRequest";

describe("グリッドの Z（ルーペを等倍で開く頼み）", () => {
  it("頼んだ写真だけ、有効な時間の中だけ", () => {
    requestLoupeZoom(7, 1000);
    expect(loupeZoomRequested(7, 1000)).toBe(true);
    expect(loupeZoomRequested(7, 1000 + ZOOM_REQUEST_MS)).toBe(true);
    expect(loupeZoomRequested(7, 1001 + ZOOM_REQUEST_MS)).toBe(false);
    expect(loupeZoomRequested(8, 1000)).toBe(false);
  });

  it("忘れたら頼まれていない", () => {
    requestLoupeZoom(7, 1000);
    clearLoupeZoomRequest();
    expect(loupeZoomRequested(7, 1000)).toBe(false);
  });
});
