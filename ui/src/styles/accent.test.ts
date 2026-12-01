import { describe, expect, it } from "vitest";

import { accentByKey, DEFAULT_ACCENT, parseAccent } from "./accent";

describe("差し色", () => {
  it("保存した値を読む（知らない値・保存がないときは既定の緑）", () => {
    expect(DEFAULT_ACCENT).toBe("teal");
    expect(parseAccent("blue")).toBe("blue");
    expect(parseAccent("neutral")).toBe("neutral");
    expect(parseAccent(null)).toBe("teal");
    expect(parseAccent("purple")).toBe("purple");
    expect(parseAccent("pink")).toBe("teal");
  });

  it("矢印キーで前後の色に移り、端では反対の端へ回る", () => {
    // 並びは 白・緑・青・黄・赤・紫。
    expect(accentByKey("teal", "ArrowRight")).toBe("blue");
    expect(accentByKey("teal", "ArrowDown")).toBe("blue");
    expect(accentByKey("teal", "ArrowLeft")).toBe("neutral");
    expect(accentByKey("neutral", "ArrowUp")).toBe("purple");
    expect(accentByKey("purple", "ArrowRight")).toBe("neutral");
    expect(accentByKey("blue", "Home")).toBe("neutral");
    expect(accentByKey("blue", "End")).toBe("purple");
    expect(accentByKey("blue", "a")).toBeNull();
  });
});
